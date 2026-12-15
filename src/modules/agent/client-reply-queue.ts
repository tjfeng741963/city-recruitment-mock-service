import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { isDirectRecipient } from "../messaging/recipient-binding.js";

export const REPLY_QUEUE_FRESH_MS = 60_000;
const ACTIONS = ["top", "pause", "skip", "resume", "review_opening"] as const;
type Action = typeof ACTIONS[number];
type Snapshot = { account_id:string;epoch:string;sequence:number;observed_at:number;received_at:number;total:number;executable:number;items_json:string;retired_epochs_json:string };
type Item = {conv_id:string;message_id:string;version:string;state:string;order:number;nickname:string;preview:string;queued_at:number;count:number;error:string;reply_preview:string;priority:number;can_review_opening?:boolean;can_reconcile_reply?:boolean};
const STATES = ["pending","generating","sending","paused","held","unknown","failed","waiting"];
const text = (v:unknown,n=200) => typeof v === "string" ? v.slice(0,n) : "";
const number = (v:unknown) => typeof v === "number" && Number.isSafeInteger(v) && v>=0 ? v : 0;
const object = (v:unknown):Record<string,unknown> => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string,unknown> : {};

export function readReplyQueue(db:DatabaseSync,device:string,now=Date.now()) {
  const snapshot=db.prepare("SELECT * FROM client_reply_queue WHERE device_code=?").get(device) as Snapshot|undefined;
  const account=db.prepare("SELECT account_id FROM bridge_devices WHERE device_code=?").get(device)?.account_id;
  const valid=Boolean(snapshot && account && account===snapshot.account_id);
  const stale=!valid || now-snapshot!.received_at>REPLY_QUEUE_FRESH_MS || now-snapshot!.observed_at>90_000;
  const stored:Item[]=valid?JSON.parse(snapshot!.items_json):[];
  const items=stored.map(item=>{
    const row=db.prepare("SELECT customer_id FROM agent_conversations WHERE device_code=? AND external_conversation_id=? LIMIT 2").all(device,item.conv_id);
    return {...item,customer_id:row.length===1?Number(row[0].customer_id):null};
  });
  const controls=db.prepare(`SELECT r.id,r.conv_id,r.version,r.action,r.status,r.reason,r.created_at,r.completed_at,r.review_note,r.operator_id,
    COALESCE((SELECT nickname FROM agent_conversations c WHERE c.device_code=r.device_code AND c.external_conversation_id=r.conv_id LIMIT 1),'') AS nickname
    FROM client_reply_controls r WHERE r.device_code=? ORDER BY created_at DESC,r.rowid DESC LIMIT 50`).all(device);
  return {supported:valid,stale,account_id:valid?snapshot!.account_id:"",epoch:valid?snapshot!.epoch:"",
    captured_at:valid?snapshot!.observed_at:0,received_at:valid?snapshot!.received_at:0,
    total:valid?snapshot!.total:0,executable:valid?snapshot!.executable:0,
    truncated:valid && snapshot!.total>items.length,items,controls};
}

export function requestReplyControl(db:DatabaseSync,device:string,operator:number,input:Record<string,unknown>,now=Date.now()) {
  const snapshot=readReplyQueue(db,device,now);
  if (!snapshot.supported || snapshot.stale) throw new Error("客户端队列尚未同步或已过期，请刷新后再操作");
  if (input.account_id!==snapshot.account_id || input.epoch!==snapshot.epoch) throw new Error("企微账号或客户端已变化，请刷新");
  const action=text(input.action) as Action;
  if (!ACTIONS.includes(action)) throw new Error("不支持的队列操作");
  const item=snapshot.items.find(row=>row.conv_id===input.conv_id && row.version===input.version);
  if (!item || !isDirectRecipient(snapshot.account_id,item.conv_id)) throw new Error("来信已变化，请刷新");
  if (action==="review_opening" ? item.state!=="held" || item.can_review_opening!==true :
      action==="resume" ? item.state!=="paused" : !["pending","failed","waiting","generating"].includes(item.state))
    throw new Error("该轮已经发送、被拦截或待核对，不能执行此操作");
  const reviewNote=typeof input.review_note==="string"?input.review_note.trim():"";
  if (action==="review_opening" && (input.verified_unsent!==true || reviewNote.length<4 || reviewNote.length>500))
    throw new Error("请核对企微实际聊天，确认本轮没有发出任何开场及回复，并填写4至500字说明");
  const existing=db.prepare("SELECT id FROM client_reply_controls WHERE device_code=? AND conv_id=? AND status='pending'").get(device,item.conv_id);
  if (existing) throw new Error("该客户仍有操作等待客户端确认");
  const id=randomUUID();
  db.prepare(`INSERT INTO client_reply_controls(id,device_code,account_id,epoch,conv_id,version,action,operator_id,created_at,review_note,verified_unsent)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(id,device,snapshot.account_id,snapshot.epoch,item.conv_id,item.version,action,operator,now,
      action==="review_opening"?reviewNote:"",action==="review_opening"?1:0);
  return {ok:true,id,status:"pending" as const};
}

/** Restart requests reconciliation; a device snapshot is never rewritten as a successful retry. */
export function requestRestartReconciliation(db:DatabaseSync,device:string,convId:string,operator:number,now=Date.now()) {
  let snapshot:ReturnType<typeof readReplyQueue>;
  try { snapshot=readReplyQueue(db,device,now); }
  catch { return {controls:[],skipped:"客户端队列快照无法读取，未提交核对"}; }
  if (!snapshot.supported || snapshot.stale) return {controls:[],skipped:"客户端队列尚未同步或已过期，未提交核对"};
  if (!isDirectRecipient(snapshot.account_id,convId)) return {controls:[],skipped:"未找到当前企微账号下对应的私聊，未提交核对"};
  const item=snapshot.items.find(row=>row.conv_id===convId);
  if (!item && snapshot.truncated) return {controls:[],skipped:"该会话不在本次同步的队列范围内，未提交核对"};
  if (item?.state==="paused") return {controls:[],skipped:"本轮已暂停，可在客户端队列中恢复"};
  if (!item || !["held","unknown"].includes(item.state)) return {controls:[],skipped:"当前队列没有需要核对的未回复轮次"};
  if (item.can_reconcile_reply!==true) return {controls:[],skipped:"此 Windows 客户端暂未上报重启核对能力，未提交核对"};
  const existing=db.prepare(`SELECT id,account_id,epoch,version,action FROM client_reply_controls
    WHERE device_code=? AND conv_id=? AND status='pending'`).get(device,convId);
  const action="reconcile_reply",status="pending";
  if (existing) {
    if (existing.action===action && existing.account_id===snapshot.account_id && existing.epoch===snapshot.epoch && existing.version===item.version)
      return {controls:[{id:String(existing.id),conv_id:convId,action,status}],skipped:""};
    return {controls:[],skipped:"该会话已有操作等待客户端确认，未重复提交"};
  }
  const id=randomUUID();
  db.prepare(`INSERT INTO client_reply_controls(id,device_code,account_id,epoch,conv_id,version,action,operator_id,created_at)
    VALUES (?,?,?,?,?,?,?,?,?)`).run(id,device,snapshot.account_id,snapshot.epoch,convId,item.version,action,operator,now);
  return {controls:[{id,conv_id:convId,action,status}],skipped:""};
}

/** Non-input control exchange: a stale epoch can neither apply receipts nor replace the current queue. */
export function syncReplyQueue(db:DatabaseSync,device:string,input:Record<string,unknown>,now=Date.now()) {
  const account=text(input.account_id),epoch=text(input.epoch,80),sequence=number(input.sequence);
  const current=db.prepare("SELECT account_id FROM bridge_devices WHERE device_code=?").get(device)?.account_id;
  if (!account || account!==current || !epoch || !sequence) throw new Error("账号或队列运行代次不匹配");
  const prior=db.prepare("SELECT * FROM client_reply_queue WHERE device_code=?").get(device) as Snapshot|undefined;
  const retired:string[]=prior?JSON.parse(prior.retired_epochs_json):[];
  if (retired.includes(epoch) || (prior?.epoch===epoch && sequence<=prior.sequence)) throw new Error("队列快照已过期");
  if (prior && prior.epoch!==epoch) retired.push(prior.epoch);
  const observed=number(input.observed_at);
  if (!observed || observed>now+5000) throw new Error("无效的队列采集时间");
  if (!Array.isArray(input.items) || input.items.length>500) throw new Error("队列快照格式错误");
  const seen=new Set<string>();
  const items:Item[]=[];
  for (const raw of input.items) {
    const row=object(raw),conv=text(row.conv_id),state=text(row.state,30);
    // 群聊、自己的会话这类运营无法操作的项直接跳过：它们不该让整包快照作废。
    // 旧客户端会把 `S:<自己>_<自己>` 当成单聊上报，一条脏数据导致整个队列同步
    // 恒返回 409，网页队列永远为空，暂停/恢复/置顶全部失效。
    if (!isDirectRecipient(account,conv)) continue;
    if (seen.has(conv) || !text(row.message_id) || !text(row.version,80) || !STATES.includes(state))
      throw new Error("队列项无效");
    seen.add(conv);
    items.push({conv_id:conv,message_id:text(row.message_id),version:text(row.version,80),state,
      order:number(row.order),nickname:text(row.nickname,100),preview:text(row.preview,500),queued_at:number(row.queued_at),
      count:Math.max(1,number(row.count)),error:text(row.error,300),reply_preview:text(row.reply_preview,500),priority:number(row.priority),
      can_review_opening:state==="held" && row.can_review_opening===true,
      can_reconcile_reply:["held","unknown"].includes(state) && row.can_reconcile_reply===true});
  }
  // 被跳过的项不再计入总数，否则看板会把它们算成「截断丢失」。
  const dropped=Math.max(0,input.items.length-items.length);
  const total=Math.max(items.length,number(input.total)-dropped),executable=Math.min(number(input.executable),total);
  if (total<items.length) throw new Error("队列统计无效");
  db.exec("SAVEPOINT reply_queue_sync");
  try {
    if (prior?.epoch!==epoch || prior?.account_id!==account) db.prepare(`UPDATE client_reply_controls SET status='expired',
      reason='企微账号或客户端已变化',completed_at=? WHERE device_code=? AND status='pending'`).run(now,device);
    db.prepare(`INSERT INTO client_reply_queue(device_code,account_id,epoch,sequence,observed_at,received_at,total,executable,items_json,retired_epochs_json)
      VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(device_code) DO UPDATE SET account_id=excluded.account_id,epoch=excluded.epoch,
      sequence=excluded.sequence,observed_at=excluded.observed_at,received_at=excluded.received_at,total=excluded.total,
      executable=excluded.executable,items_json=excluded.items_json,retired_epochs_json=excluded.retired_epochs_json`)
      .run(device,account,epoch,sequence,observed,now,total,executable,JSON.stringify(items),JSON.stringify(retired));
    for (const raw of Array.isArray(input.receipts)?input.receipts.slice(0,100):[]) {
      const receipt=object(raw),status=text(receipt.status);
      if (!["applied","expired","rejected"].includes(status)) continue;
      db.prepare(`UPDATE client_reply_controls SET status=?,reason=?,completed_at=? WHERE id=? AND device_code=?
        AND account_id=? AND epoch=? AND status='pending'`).run(status,text(receipt.reason,300),now,text(receipt.id),device,account,epoch);
    }
    db.prepare(`UPDATE client_reply_controls SET status='expired',reason='操作超时，未获客户端确认',completed_at=?
      WHERE device_code=? AND status='pending' AND created_at<?`).run(now,device,now-120_000);
    const controls=db.prepare(`SELECT id,account_id,epoch,conv_id,version,action,created_at,operator_id,review_note,verified_unsent FROM client_reply_controls
      WHERE device_code=? AND account_id=? AND epoch=? AND status='pending' ORDER BY created_at,rowid LIMIT 50`).all(device,account,epoch)
      .map(row=>({...row,verified_unsent:row.verified_unsent===1}));
    db.exec("RELEASE reply_queue_sync");
    return {ok:true,controls};
  } catch(error) {db.exec("ROLLBACK TO reply_queue_sync; RELEASE reply_queue_sync");throw error;}
}
