export type InterviewRound = { enabled:boolean; mode:"after"|"next_day"; wait_minutes:number; text:string };
export type InterviewSchedule = { rounds:InterviewRound[]; min_gap_minutes:number; expiry_minutes:number };

export function parseInterviewSchedule(input:unknown):InterviewSchedule {
  const raw=input as Partial<InterviewSchedule> | null;
  if (!raw || !Array.isArray(raw.rounds) || !raw.rounds.length || raw.rounds.length>3) throw new Error("请配置1至3轮面试跟进");
  const rounds=raw.rounds.map((item):InterviewRound=>{
    if (!item || typeof item.enabled!=="boolean" || !["after","next_day"].includes(item.mode)
      || !Number.isInteger(item.wait_minutes) || item.wait_minutes<1 || item.wait_minutes>10080
      || typeof item.text!=="string" || !item.text.trim() || item.text.length>2000
      || /【(?:图片|视频|文件)[:：]/.test(item.text)) throw new Error("每轮须设置有效时间和固定文字话术");
    return {enabled:item.enabled,mode:item.mode,wait_minutes:item.mode==="next_day"?1440:item.wait_minutes,text:item.text.trim()};
  });
  const offsets=rounds.filter(r=>r.enabled).map(r=>r.wait_minutes);
  if (!offsets.length || offsets.some((n,i)=>i>0 && n<=offsets[i-1])) throw new Error("启用轮次的等待时间须递增，至少启用一轮");
  const gap=raw.min_gap_minutes??60, expiry=raw.expiry_minutes??1440;
  if (!Number.isInteger(gap)||gap<60||gap>10080||!Number.isInteger(expiry)||expiry<60||expiry>10080) throw new Error("发送最小间隔和过期时间须为60至10080分钟");
  return {rounds,min_gap_minutes:gap,expiry_minutes:expiry};
}

export function nextSendWindow(now:number,start:number,end:number):number {
  const day=86400_000, midnight=Math.floor((now+8*3600_000)/day)*day-8*3600_000;
  return now<midnight+start*60_000?midnight+start*60_000:now>=midnight+end*60_000?midnight+day+start*60_000:now;
}
export function interviewRoundTimes(schedule:InterviewSchedule,anchor:number,start:number,end:number) {
  return schedule.rounds.flatMap((r,i)=>r.enabled?[{round:i+1,due_at:nextSendWindow(anchor+r.wait_minutes*60_000,start,end),text:r.text}]:[]);
}
