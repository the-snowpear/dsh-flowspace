// packages/flowspace/src/sdk/index.ts
var readOnlyFaces = ["fingerprint", "needs", "onConnect", "onConfigChange", "define"];
function defineNode(node) {
  return node;
}
function definePack(pack) {
  return pack;
}
export {
  defineNode,
  definePack,
  readOnlyFaces
};
