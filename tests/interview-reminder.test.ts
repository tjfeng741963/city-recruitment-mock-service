import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { migrateDatabase } from '../src/db/migrate.js';
import { DeviceBridgeStore } from '../src/modules/messaging/device-bridge.js';
import { authorizeRecontactCommand, setRecontactDevice } from '../src/modules/recontact/recontact.js';

describe('day-before confirmed interview reminders', () => {
  let db: DatabaseSync, bridge: DeviceBridgeStore, now: number, customer: number;
  const code='reminder-device', contact='S:account_candidate';
  beforeEach(() => {
    now=Date.parse('2026-12-13T17:59:00+08:00');
    vi.spyOn(Date,'now').mockImplementation(()=>now);
    db=new DatabaseSync(':memory:'); migrateDatabase(db);
    db.prepare("INSERT INTO service_positions(id,position_name,status,data_json) VALUES(99,'提醒岗位','enabled','{}')").run();
    db.prepare("INSERT INTO agent_devices(device_name,status,data_json) VALUES('提醒设备','enabled',?)")
      .run(JSON.stringify({device_code:code,agent_position_id:99}));
    bridge=new DeviceBridgeStore(db,()=>now); bridge.pair(code); bridge.heartbeat(code,'online','account');
    customer=bridge.contact(code,contact,'张三');
    bridge.claim(code,'',true); setRecontactDevice(db,code,true,now);
    db.prepare("INSERT INTO agent_messages(device_code,customer_id,direction,content,status,created_at) VALUES(?,?,'inbound','我确定去','received',?)")
      .run(code,customer,new Date(now-600000).toISOString());
    db.prepare(`INSERT INTO agent_archive(session_key,position_id,name,phone,interview_date,interview_time,interview_confirmed)
      VALUES(?,99,'张三','13800138000','2026-12-14','12:00',1)`).run(contact);
    db.prepare("INSERT INTO interview_reminder_rules(position_id,enabled,send_minute,template) VALUES(99,1,1080,?)")
      .run('{姓名}，提醒你明天{面试时间}参加面试。');
  });
  afterEach(()=>{db.close();vi.restoreAllMocks();});
  const claim=()=>{bridge.heartbeat(code,'online','account');return bridge.claim(code,'',true);};
  const due=()=>{now=Date.parse('2026-12-13T18:00:00+08:00');return claim();};

  it('persists a single schedule before due and requires the real private-chat receipt',()=>{
    expect(claim()).toBeNull();
    expect(db.prepare("SELECT due_at FROM recontact_jobs WHERE stage='interview_reminder'").get()?.due_at).toBe(now+60000);
    const cmd=due()!;
    expect(cmd).toMatchObject({kind:'recontact',content:'张三，提醒你明天12:00参加面试。'});
    expect(authorizeRecontactCommand(db,code,cmd.id,cmd.lease_token,now)).toEqual({ok:true});
    bridge.receipt(code,cmd.id,cmd.lease_token,'succeeded',contact+':999');
    expect(claim()).toBeNull();
    expect(db.prepare('SELECT status FROM recontact_jobs').all()).toEqual([{status:'sent'}]);
  });
  it.each(['cancel','reschedule','takeover','attended','arrived','disabled','account','paused','retimed'] as const)('vetoes %s before final send',action=>{
    const cmd=due()!;
    if(action==='cancel') db.prepare('UPDATE agent_archive SET interview_confirmed=0').run();
    if(action==='reschedule') db.prepare("UPDATE agent_archive SET interview_date='2026-12-15'").run();
    if(action==='takeover') db.prepare('UPDATE agent_conversations SET takeover=1').run();
    if(action==='attended') db.prepare("UPDATE agent_conversations SET recruit_status='checked_in'").run();
    if(action==='arrived') db.prepare("UPDATE agent_archive SET arrival_status='arrived'").run();
    if(action==='retimed') db.prepare('UPDATE interview_reminder_rules SET send_minute=1230').run();
    if(action==='disabled') db.prepare('UPDATE interview_reminder_rules SET enabled=0').run();
    if(action==='account') bridge.heartbeat(code,'online','other-account');
    if(action==='paused') db.prepare('INSERT INTO agent_account_controls(device_code,paused,updated_at) VALUES(?,1,?)').run(code,now);
    expect(authorizeRecontactCommand(db,code,cmd.id,cmd.lease_token,now).ok).toBe(false);
  });
  it('retains the booking after a casual inbound and uses the latest inbound proof',()=>{
    claim();
    db.prepare("INSERT INTO agent_messages(device_code,customer_id,direction,content,status,created_at) VALUES(?,?,'inbound','谢谢','received',?)")
      .run(code,customer,new Date(now).toISOString());
    expect(due()?.content).toContain('提醒你明天');
  });
  it('requeues an unsent reminder vetoed by the client after a casual inbound during its lease',()=>{
    const cmd=due()!;
    db.prepare("INSERT INTO agent_messages(device_code,customer_id,direction,content,status,created_at) VALUES(?,?,'inbound','谢谢','received',?)")
      .run(code,customer,new Date(now).toISOString());
    bridge.receipt(code,cmd.id,cmd.lease_token,'failed','',false,'候选人已回复，复聊停止');
    now+=30001;
    expect(claim()?.content).toContain('提醒你明天');
    expect(db.prepare('SELECT COUNT(*) n FROM recontact_jobs').get()?.n).toBe(1);
  });
  it('recovers a persisted schedule after recreating the bridge',()=>{
    claim();bridge=new DeviceBridgeStore(db,()=>now);
    expect(due()?.kind).toBe('recontact');
    expect(db.prepare('SELECT COUNT(*) n FROM recontact_jobs').get()?.n).toBe(1);
  });
  it('replaces a future reminder immediately when the interview moves to an earlier day',()=>{
    db.prepare("UPDATE agent_archive SET interview_date='2026-12-20'").run();
    claim();
    db.prepare("UPDATE agent_archive SET interview_date='2026-12-14'").run();
    expect(due()?.content).toContain('提醒你明天');
    expect(db.prepare('SELECT status FROM recontact_jobs ORDER BY id').all()).toEqual([{status:'cancelled'},{status:'sending'}]);
  });
  it.each(['该客户本轮已暂停或待核对', '人工取消'])('restores a never-issued reminder only for a cleared local hold (%s)', reason => {
    claim();
    db.prepare("UPDATE recontact_jobs SET status='cancelled',reason=? WHERE stage='interview_reminder'").run(reason);
    db.prepare("UPDATE recontact_steps SET status='cancelled',reason=?").run(reason);
    const result = due();
    if (reason === '人工取消') expect(result).toBeNull();
    else expect(result?.content).toContain('提醒你明天');
    expect(db.prepare('SELECT COUNT(*) n FROM recontact_jobs').get()?.n).toBe(1);
  });
  it.each(['confirmed','same-turn','unconfirmed','other-recipient','no-outbound','paused','newer-request'])(
    'checks an older uncertain reply against the latest private delivery before restoring a reminder (%s)', scenario => {
      claim();
      db.prepare("UPDATE recontact_jobs SET status='cancelled',reason='该客户本轮已暂停或待核对'").run();
      db.prepare("UPDATE recontact_steps SET status='cancelled'").run();
      db.prepare("UPDATE agent_messages SET wecom_inbound_id='41' WHERE customer_id=?").run(customer);
      const incoming = (id:string,content:string,delta:number) => {
        db.prepare(`INSERT INTO agent_messages(device_code,customer_id,direction,content,status,created_at,wecom_inbound_id)
          VALUES(?,?,'inbound',?,'received',?,?)`).run(code,customer,content,new Date(now-delta).toISOString(),id);
      };
      incoming('43','视频发一下',120000);
      if (scenario === 'newer-request') incoming('45','还有疑问',1000);
      if (scenario !== 'no-outbound') {
        db.prepare(`INSERT INTO agent_messages(device_code,customer_id,direction,content,status,created_at)
          VALUES(?,?,'outbound','给你发工作视频','sent',?)`).run(code,customer,new Date(now-60000).toISOString());
      }
      db.prepare(`INSERT INTO agent_execution_trace(trace_id,session_key,device_code,position_id,engine,status,
        request_text,delivery_status,delivery_message_id,created_at,delivery_at)
        VALUES('video',?,?,99,'agent','succeeded',?,?,?,?,?)`).run(contact,code,'好的\n视频发一下',
          scenario === 'unconfirmed' ? 'unknown' : 'sent', (scenario === 'other-recipient' ? 'S:account_other' : contact)+':44',
          new Date(now-90000).toISOString(),new Date(now-50000).toISOString());
      const item = {conv_id:contact,message_id:scenario === 'same-turn' ? '43' : '41',
        state:scenario === 'paused' ? 'paused' : 'unknown'};
      db.prepare(`INSERT INTO client_reply_queue(device_code,account_id,epoch,sequence,observed_at,received_at,total,executable,items_json)
        VALUES(?,'account','epoch',1,?,?,1,0,?)`).run(code,now,now,JSON.stringify([item]));
      const command = due();
      if (scenario === 'confirmed') expect(command?.content).toContain('提醒你明天');
      else expect(command).toBeNull();
      expect(db.prepare('SELECT COUNT(*) n FROM recontact_jobs').get()?.n).toBe(1);
    });
  it('restores a cancelled plan after re-enabling when it has never issued a command',()=>{
    claim();
    db.prepare('UPDATE interview_reminder_rules SET enabled=0').run();claim();
    db.prepare('UPDATE interview_reminder_rules SET enabled=1').run();
    expect(due()?.content).toContain('提醒你明天');
    expect(db.prepare('SELECT COUNT(*) n FROM recontact_jobs').get()?.n).toBe(1);
  });
  it('replaces a definitely unsent leased reminder after moving its configured time later',()=>{
    const cmd=due()!;
    db.prepare('UPDATE interview_reminder_rules SET send_minute=1230').run();
    bridge.receipt(code,cmd.id,cmd.lease_token,'failed','',false,'面试预约或提醒设置已变更');
    expect(claim()).toBeNull();
    now=Date.parse('2026-12-13T20:30:00+08:00');
    expect(claim()?.content).toContain('提醒你明天');
  });
  it('preserves a manual cancellation and an unknown send across later polls',()=>{
    claim();
    db.prepare("UPDATE recontact_jobs SET status='cancelled',reason='人工取消'").run();
    expect(due()).toBeNull();
    db.prepare("UPDATE recontact_jobs SET status='unknown',reason='发送结果待核对'").run();
    expect(claim()).toBeNull();
    expect(db.prepare('SELECT COUNT(*) n FROM recontact_jobs').get()?.n).toBe(1);
  });
  it('expires the reminder at the end of the day before the interview',()=>{
    claim();now=Date.parse('2026-12-14T09:00:00+08:00');
    expect(claim()).toBeNull();
    expect(db.prepare('SELECT status FROM recontact_jobs').get()?.status).toBe('cancelled');
  });
});
