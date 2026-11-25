import type { MessageEndpointAdapter } from "../../sdk/index.ts";
import type { FlowNode } from "../../types.ts";

/** Adapters own transport only; delivery policy and durable state belong to MessageService. */
export class MessageAdapterRegistry {
  private readonly adapters = new Map<string, MessageEndpointAdapter<FlowNode>>();

  register(adapter: MessageEndpointAdapter<FlowNode>): () => void {
    if (this.adapters.has(adapter.kind)) throw new Error("消息适配器已注册：" + adapter.kind);
    this.adapters.set(adapter.kind, adapter);
    return () => { if (this.adapters.get(adapter.kind) === adapter) this.adapters.delete(adapter.kind); };
  }

  get(kind: string): MessageEndpointAdapter<FlowNode> | undefined { return this.adapters.get(kind); }

  forNode(node: FlowNode): MessageEndpointAdapter<FlowNode> | undefined {
    const matches = [...this.adapters.values()].filter(adapter => adapter.supports(node));
    if (matches.length > 1) throw new Error("节点匹配多个消息适配器：" + node.id);
    return matches[0];
  }

  async dispose(): Promise<void> {
    const adapters = [...this.adapters.values()];
    this.adapters.clear();
    await Promise.all(adapters.map(adapter => adapter.dispose?.()));
  }
}
