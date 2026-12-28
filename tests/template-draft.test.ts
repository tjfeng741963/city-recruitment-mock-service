import { expect, it } from "vitest";
import { changedSections, mergeDraft, storageKey, type PositionDraft, type SavedDraft } from "../frontend-vue/src/views/templateDraft";

it("keeps manual text and FAQ identities across a source change without transferring a changed attachment", () => {
  const draft:SavedDraft = {
    timestamp:1, versions:{"话术流程":"before","接待人设":"same"},
    values:{name:"人工填写的名称",persona:"人工接待", "faq.11.answer":"保留答复","node.old.0":"保留已删除节点文字"},
    originals:{persona:"旧人设","faq.11.answer":"原答复","node.old.0":"旧内容",name:""},
    included:[11],files:[{name:"m2",category:"食堂",sha256:"old",kind:"image"}],
    replacements:{"missing-abc":"m2"},orphaned:{},
  };
  const next = {
    name:"",draft:{persona:"新版默认人设",notice:"{姓名}你好",group_format:"{姓名}{手机号}"},
    index:{versions:{"话术流程":"new","接待人设":"same"},faqs:[17,11],missing:[{key:"missing-abc",kind:"image",label:"图片"}],nodes:[],manual:[]},
    texts:[{key:"faq.11.answer",label:"问答 2 · 答复",text:"已修改答复",limit:2000,optional:false,faq:1}],
    snapshot:{faqs:[{issue:""},{issue:""}],assets:[{name:"m2",category:"食堂",kind:"image",sha256:"new"}]},
  } as PositionDraft;
  expect(changedSections(draft,next)).toEqual(["话术流程","已选素材 · 食堂 m2 已变化或停用"]);
  const merged=mergeDraft(next,draft);
  expect(merged.chosen).toEqual([1]);
  expect(merged.values).toEqual({name:"人工填写的名称",persona:"人工接待","faq.11.answer":"保留答复"});
  expect(merged.orphaned).toEqual({"node.old.0":"保留已删除节点文字"});
  expect(merged.files).toEqual([]);
  expect(merged.replacements).toEqual({});
  expect(merged.differences.join(" ")).toContain("已修改答复");
});

it("partitions browser drafts by enterprise, administrator and source",()=>{
  const keys=["[1,1,owner]","[2,1,owner]","[2,2,admin]"].flatMap(scope=>
    ["position:42","position:43","manual","version:42"].map(key=>storageKey(scope,key)));
  expect(new Set(keys)).toHaveLength(12);
  expect(storageKey("","manual")).toBe("");
});
