// packages/flowspace/src/sdk/index.ts
var agentReferenceSlots = ["identity", "skill", "context", "prompt", "inject", "tool", "check"];
var readOnlyFaces = ["fingerprint", "needs", "onConnect", "onConfigChange", "define"];
function defineNode(node) {
  return node;
}
function definePack(pack) {
  return pack;
}
export {
  agentReferenceSlots,
  defineNode,
  definePack,
  readOnlyFaces
};
