import { describe,expect,it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { appointmentConsentSignal, appointmentSlotFromPrompt, dateCandidates, interpretAppointmentConsent, isAppointmentConfirmationPrompt, resolveAppointmentConsent } from "../src/modules/agent/appointment-consent.js";

it.each([
  ["3号中午12点半", "2026-12-29", ["2027-01-03"]],
  ["下周日", "2026-12-29", ["2027-01-10"]],
  ["下周日", "2026-12-27", ["2027-01-03"]],
  ["3号或4号", "2026-12-29", ["2027-01-03", "2027-01-04"]],
  ["3号线到28号门", "2026-12-29", []],
  ["工厂正大门，万宝北28号,36号", "2026-12-29", []],
  ["31号", "2027-02-24", []],
  ["1月3号中午", "2026-12-29", ["2027-01-03"]],
] as const)("面试短日期以原消息当天为准 %s %s", (text, day, dates) => {
  expect([...dateCandidates(text, day)]).toEqual(dates);
});

const resolve = (query:string,over:Partial<Parameters<typeof resolveAppointmentConsent>[0]>={}) => resolveAppointmentConsent({
  query,pending:true,scheduleComplete:true,modelConfirmed:false,previousConfirmed:false,scheduleChanged:false,...over,
});
describe("contextual appointment consent",()=>{
  it('keeps attendance confirmation separate from a later working-hours condition', () => {
    expect(resolve('确定\n确定那个工时8:00到20：00不加班就可以了')).toBe(true);
    expect(resolve('可以，没有任何费用吧')).toBe(true);
    expect(resolve('我确定来啊\n下星期一\n确定那个工时8:00到20：00不加班就可以了')).toBe(true);
    for (const query of ['没有任何费用吧', '如果加班能不能不加', '上班时间还是8点到20点吗']) {
      expect(resolve(query, {previousConfirmed:true,scheduleChanged:true})).toBe(true);
    }
    for(const query of ['我住得远，每天回家要兼顾家庭','我每天来回两个小时，要赶末班公交','有班车到地铁站吗']) {
      expect(resolve(query,{previousConfirmed:true,scheduleChanged:true})).toBe(true);
    }
    expect(resolve('我确定来，如果有空的话')).toBe(false);
    expect(resolve('如果不加班我才去')).toBe(false);
    expect(resolve('好的\n如果要加班的话我再考虑一下')).toBe(false);
    expect(resolve('好的\n如果不加班我就去')).toBe(false);
    for(const query of ['好的\n如果要加班就算了','好的\n如果收费那就算了','好的\n要加班的话先别安排',
      '好的\n要加班就算了','好的\n收费就算了','好的\n加班我不接受']) expect(resolve(query)).toBe(false);
  });
  it('preserves a confirmed appointment during commute questions even when the model changes the time', () => {
    for (const query of ['我住得远，每天回家要兼顾家庭','我每天来回两个小时，要赶末班公交','有班车到地铁站吗']) {
      expect(resolve(query,{previousConfirmed:true,scheduleChanged:true})).toBe(true);
    }
  });
  it.each(["好的","好滴","好的好的","可以啊","行的","没问题，谢谢","嗯嗯","OK","👌","收到"])("accepts %s only with a concrete pending arrangement",query=>{
    expect(appointmentConsentSignal(query)).toBe("ack");
    expect(resolve(query)).toBe(true);
    expect(resolve(query,{pending:false,modelConfirmed:true})).toBe(false);
  });
  it.each(["好的，但我不一定能去","可以，有空我去","我尽量明天下午两点来面试","如果没事我明天14点过去","再看看","我考虑一下","应该可以"])("does not turn a tentative answer into consent: %s",query=>{
    expect(appointmentConsentSignal(query)).toBe("tentative");
    expect(resolve(query,{modelConfirmed:true})).toBe(false);
  });
  it.each(["不去了","好的，但是我去不了","没时间","取消报名","我不能来","工资太低，请撤销"])("revokes pending consent after %s",query=>{
    expect(resolve(query,{previousConfirmed:true,modelConfirmed:true})).toBe(false);
  });
  it.each(["可以明天去吗？","明天14点能不能去面试","工资多少","面试在哪里","我明天会来吗？"])("does not treat a question as consent: %s",query=>{
    expect(resolve(query,{modelConfirmed:true})).toBe(false);
  });
  it("understands an explicit commitment followed by a separate address question",()=>{
    expect(resolve("这个时间挺合适的，就这样定吧")).toBe(true);
    expect(resolve("我明天下午两点过去，地址在哪？",{modelConfirmed:true,pending:false})).toBe(true);
    expect(resolve("我会准时到的")).toBe(true);
    expect(resolve("我想去面试",{pending:false,modelConfirmed:true})).toBe(false);
    expect(resolve("明天14点",{pending:false,modelConfirmed:true})).toBe(true);
    expect(resolve("明天去",{pending:false,modelConfirmed:true})).toBe(false);
  });
  it("does not confirm incomplete or changed arrangements through a short acknowledgement",()=>{
    expect(resolve("好的",{scheduleComplete:false})).toBe(false);
    expect(resolve("好的",{pending:false,previousConfirmed:true,scheduleChanged:true})).toBe(false);
  });
  it.each(["🙂", "😕", "👎", "👍 👎"])("returns an unconfirmed signal without model inference for %s", async query => {
    const db = new DatabaseSync(":memory:");
    try {
      expect(await interpretAppointmentConsent(db, query, { date: "2026-12-11", time: "12:00" }))
        .toEqual({ signal: "other", uncertain: false });
    } finally {
      db.close();
    }
  });
  it("distinguishes an appointment review from acknowledgement of salary",()=>{
    expect(isAppointmentConfirmationPrompt("面试安排是12月1日下午两点，这样可以吗？")).toBe(true);
    expect(isAppointmentConfirmationPrompt("面试安排是2026-12-01 14:00，你确定能来吗？")).toBe(true);
    expect(isAppointmentConfirmationPrompt("面试在明天14点，工资能接受吗？")).toBe(false);
    expect(isAppointmentConfirmationPrompt("这个工资安排可以接受吗？")).toBe(false);
    expect(isAppointmentConfirmationPrompt("明天14点可以面试，你想哪天几点？")).toBe(false);
    expect(isAppointmentConfirmationPrompt("12月7日12点可以面试。你知道地址吗？")).toBe(false);
  });

  it("reads the attendance question instead of general opening hours or travel times", () => {
    expect(appointmentSlotFromPrompt("面试时间是12点到12点半，你12月7日下午12点能到吗？11点出门就行。", "2026-12-01"))
      .toEqual({ date: "2026-12-07", time: "12:00" });
    expect(appointmentSlotFromPrompt("面试12月7日12点或13点，你可以来吗？", "2026-12-01")).toBeUndefined();
  });

  it.each([
    "明天14:00面试名额已经满了，你可以后天来吗？",
    "明天14:00面试，你后天能过来吗？",
    "面试不用来。明天14:00有安全培训，你能参加吗？",
    "面试是明天14:00。你能来参加安全培训吗？",
    "明天14:00面试已经取消，你确定能来吗？",
    "明天14:00面试，你确定能来吗？刚收到通知，这场已经取消了。",
    "下一场面试是明天14:00，你确定能来吗？刚收到通知，这场已经取消了。",
    "面试取消了，明天14:00你确定能来吗？",
  ])("does not confirm an excluded, mismatched or unrelated slot: %s", prompt => {
    expect(appointmentSlotFromPrompt(prompt, "2026-12-12", "每天14:00-16:00")).toBeUndefined();
  });

  it("can confirm a specific replacement after the former interview slot was canceled", () => {
    const prompt = "明天14:00的面试已取消，下一场面试是后天14:00，你确定能来吗？";
    expect(appointmentSlotFromPrompt(prompt, "2026-12-12", "每天14:00-16:00"))
      .toEqual({ date: "2026-12-14", time: "14:00" });
  });

  it("keeps the interview slot across arrival instructions in the same confirmation message", () => {
    const sent = "收到，手机号也记下了~面试安排：12月14日周一下午12点到12点半准时到厂里看车间面试，到了厂门口直接给我打电话或发信息就行。记得带上身份证，别穿拖鞋凉鞋短裤背心。这个面试点你确认能到吗？";
    expect(isAppointmentConfirmationPrompt(sent)).toBe(true);
    expect(appointmentSlotFromPrompt(sent, "2026-12-11", "周一 下午12点-12点半准时到"))
      .toEqual({ date: "2026-12-14", time: "12:00", configuredRange: true });
  });

  it("does not bridge another question or select between separated interview choices", () => {
    const configured = "周一 下午12点-12点半准时到";
    expect(appointmentSlotFromPrompt("面试12月14日12点。记得带身份证。工资能接受吗？你确认能来吗？", "2026-12-11", configured))
      .toBeUndefined();
    expect(appointmentSlotFromPrompt("面试12月14日12点。12月15日14点也可以。记得带身份证。你确认能来吗？", "2026-12-11", configured))
      .toBeUndefined();
    expect(appointmentSlotFromPrompt("面试12月14日12点。13点也可以。记得带身份证。你确认能来吗？", "2026-12-11", configured))
      .toBeUndefined();
    expect(appointmentSlotFromPrompt("面试12月14日12点。记得带身份证。你知道地址吗？", "2026-12-11", configured))
      .toBeUndefined();
  });

  it("uses the start of a single configured interview range in the delivered invitation", () => {
    const sent = "咱们这边是每周一下午12点到12点半统一进厂看车间面试的，明天（12月11日周五）暂时没有安排哈～最近的一场就是12月14日周一下午12点到12点半，你看这天方便过来吗？";
    const configured = "周一 下午12点-12点半准时到";
    expect(appointmentSlotFromPrompt(sent, "2026-12-10", configured)).toMatchObject({ date: "2026-12-14", time: "12:00" });
    expect(appointmentSlotFromPrompt(sent, "2026-12-10", "周一 下午12点-13点准时到")).toBeUndefined();
    expect(appointmentSlotFromPrompt("面试12月14日12点或12点半，你能来吗？", "2026-12-10", configured)).toBeUndefined();
    expect(appointmentSlotFromPrompt("面试12月14日或12月15日12点到12点半，你能来吗？", "2026-12-10", configured)).toBeUndefined();
    expect(appointmentSlotFromPrompt("面试在12月14日12点到12点半，或者下午2点到2点半，你能来吗？", "2026-12-10", configured)).toBeUndefined();
    expect(appointmentSlotFromPrompt("面试在12月14日12点到12点半，下午2点到2点半也可以，你能来吗？", "2026-12-10", configured)).toBeUndefined();
    expect(appointmentSlotFromPrompt("面试在12月14日周二12点到12点半，你能来吗？", "2026-12-10", configured)).toBeUndefined();
  });

  it("associates recurring hours with their explicit calendar date in a shared invitation", () => {
    const prompt = "明天（12月18日）没有面试安排，这边是每周一下午12点-12点半到厂里看车间面试，也就是12月21日周一。两位能到吗？";
    const parse = (text: string) => appointmentSlotFromPrompt(text, "2026-12-17", "周一 下午12点-12点半准时到");
    expect(parse(prompt)).toEqual({ date: "2026-12-21", time: "12:00", configuredRange: true });
    expect(parse(prompt.replace("12月21日", "12月22日"))).toBeUndefined();
    expect(parse(prompt.replace("每周一", "每周二"))).toBeUndefined();
    expect(parse(prompt.replace("12点半", "13点"))).toBeUndefined();
    expect(parse(prompt.replace("也就是", "或者"))).toBeUndefined();
  });

  it("preserves an existing booking during an unrelated question", () => {
    expect(resolve("如果有宿舍，怎么收费？", { previousConfirmed: true })).toBe(true);
    expect(resolve("我可能要先问下社保", { previousConfirmed: true, scheduleChanged: true })).toBe(true);
    expect(resolve("没时间聊工资，可以发文字吗？", { previousConfirmed: true })).toBe(true);
  });
});
