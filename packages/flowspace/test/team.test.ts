import { test } from "node:test";
import assert from "node:assert/strict";
import { roleDefinitionSchema, teamBlueprintSchema } from "../src/host/storage.ts";
import { planDelegation, rosterSlots } from "../src/host/teamDelegate.ts";
import { newNode, emptyDocument } from "../src/core/document.ts";
import { TeamAssets } from "../src/host/teamAssets.ts";
import { captureTemplate, teamRevisionDifferences } from "../src/client/templates.ts";
import { duplicateSubgraph } from "../src/client/subgraphs.ts";

const model = { provider: "fixture", model: "test" };

const role = { id: "reviewer", title: "Reviewer", description: "", persona: "Review the result", model, revision: 1 };

const slot = { slotId: "reviewer", roleId: role.id, label: "Review" };

const team = { id: "test-team", title: "Test team", lead: { persona: "Delegate", model },
  slots: [slot], norms: "", revision: 1 };

test("team storage preserves models, revisions and archive flags", () => {
  assert.deepEqual(roleDefinitionSchema.parse({ ...role, archived: true }), { ...role, archived: true });
  assert.deepEqual(teamBlueprintSchema.parse(team), team);
  assert.equal(teamBlueprintSchema.safeParse({ ...team, revision: 0 }).success, false);
});

test("delegation validates the slot and task and pins the configured role/model", () => {
  const override = { ...model, model: "override" };
  const record = {
    leadSessionId: "lead-id", nodeId: "node-id",
    roster: { team: { ...team, slots: [{ ...slot, model: override }] }, roles: [role] },
    delegations: [],
  };
  const names = new Set(["reviewer", "reviewer-2"]);
  assert.throws(() => planDelegation(record, { slot: "other", task: "Review" }, names), /Unknown team slot/);
  assert.throws(() => planDelegation(record, { slot: "reviewer", task: " " }, names));
  const plan = planDelegation(record, { slot: "reviewer", task: "Review", model }, names);
  assert.equal(plan.name, "reviewer-3");
  assert.deepEqual(plan.slot.model, override);
  assert.match(plan.prompt, /<role-persona>.*Review the result.*<\/role-persona>.*Review/s);
  assert.throws(() => planDelegation({ ...record, delegations: [{
    sessionId: "child", slotId: slot.slotId, roleId: role.id, roleRevision: 1, model: override,
  }] }, { slot: "reviewer", task: "Review" }, names), /member limit/);
});

function fakeAssets() {
  const tables: Record<string, Map<string, unknown>> = {
    roles: new Map([[role.id, role]]), teams: new Map([[team.id, team]]),
  };
  const domain = { table: (name: string) => tables[name] } as unknown as ConstructorParameters<typeof TeamAssets>[0];
  return new TeamAssets(domain, {} as ConstructorParameters<typeof TeamAssets>[1]);
}

test("role nodes wired into a canvas team become its slots, left to right", () => {
  const lead = { ...newNode("agent", 0, 0, "Canvas team"), teamConfig: { persona: "Lead", norms: "Be brief" } };
  const inline = { ...newNode("role", 300, 400, "测试员"), staffOf: lead.id, text: "Write tests", instruction: "Testing",
    teamModel: model, maxInstances: 2 };
  const library = { ...newNode("role", 0, 400, "Reviewer"), staffOf: lead.id, roleRef: role.id, slotId: "review" };
  const loose = { ...newNode("role", 600, 400, "Loose"), teamModel: model };
  const roster = fakeAssets().rosterForNode(lead, [lead, inline, library, loose]);
  assert.equal(roster.team.id, `canvas-${lead.id}`);
  assert.equal(roster.team.lead.model, undefined);
  assert.deepEqual(roster.team.slots.map((s) => [s.slotId, s.label, s.nodeId, s.maxInstances]), [
    ["review", "Reviewer", library.id, undefined],
    ["member", "测试员", inline.id, 2],
  ]);
  const inlineRole = roster.roles.find((r) => r.id === `canvas-${inline.id}`)!;
  assert.deepEqual([inlineRole.persona, inlineRole.description, inlineRole.model], ["Write tests", "Testing", model]);
  assert.equal(rosterSlots(roster).find((s) => s.slotId === "review")!.model, model);
});

test("workflow and subgraph copies preserve the reference while creating new lead sessions", () => {
  const doc = emptyDocument();
  const group = newNode("group", 0, 0, "Review");
  const member = { ...newNode("agent", 100, 90, "Team"), parentId: group.id,
    teamRef: { teamId: team.id, revision: 1 }, sessionId: "original-lead" };
  doc.nodes = [group, member];
  const template = captureTemplate(doc, group.id, "Review workflow", "", [team]);
  assert.deepEqual(template.nodes[0].teamRef, member.teamRef);
  assert.equal(template.nodes[0].sessionId, undefined);
  assert.deepEqual(teamRevisionDifferences(template, [{ ...team, revision: 2 }]), [
    { id: team.id, title: team.title, saved: 1, current: 2 },
  ]);
  const pasted = duplicateSubgraph(doc, [group.id]).nodes.find((node) => node.teamRef)!;
  assert.deepEqual(pasted.teamRef, member.teamRef);
  assert.equal(pasted.sessionId, undefined);
});

test("stale role and blueprint revisions reject without overwriting the current assets", async () => {
  const assets = new TeamAssets({ table: (name: string) => ({ get: () => name === "roles" ? role : team }) } as never, {} as never);
  await assert.rejects(assets.saveRole({ ...role, revision: 0 }), /Revision changed/);
  await assert.rejects(assets.saveTeam({ ...team, revision: 0 }), /Revision changed/);
});
