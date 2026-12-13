export interface MockApi {
  url: string;
  port: number;
  /** every parsed POST /v1/messages body, in order */
  requests: any[];
  close(): Promise<void>;
}
export function startMockApi(opts?: { port?: number; key?: string; bgDelayMs?: number }): Promise<MockApi>;
export function plan(body: unknown, opts?: { bgDelayMs?: number }): { text?: string; tool?: { name: string; input: unknown }; delayMs?: number; chunks?: number; waitMs?: number };
