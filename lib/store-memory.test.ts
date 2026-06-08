import { beforeEach, describe, expect, it } from "vitest";
import { MemoryStore } from "./store-memory";

// The MemoryStore keeps its agents/audit in module-level state shared across instances,
// so these tests are written to be independent of each other: each creates its own agent
// and filters the audit log by that agent's id rather than relying on a clean slate.
let store: MemoryStore;

beforeEach(() => {
  store = new MemoryStore();
});

describe("MemoryStore — backend", () => {
  it("reports the memory backend", () => {
    expect(store.backend()).toBe("memory");
  });
});

describe("MemoryStore — createAgent / getAgent", () => {
  it("creates an agent with a generated id, zero spend and a timestamp", async () => {
    const agent = await store.createAgent({
      name: "alpha",
      usdCap: 10,
      allowedDomains: ["api.openai.com"],
    });

    expect(agent.id).toMatch(/^agt_/);
    expect(agent.name).toBe("alpha");
    expect(agent.usdCap).toBe(10);
    expect(agent.allowedDomains).toEqual(["api.openai.com"]);
    expect(agent.spentUsd).toBe(0);
    expect(() => new Date(agent.createdAt).toISOString()).not.toThrow();
  });

  it("round-trips an agent through getAgent", async () => {
    const created = await store.createAgent({ name: "beta", usdCap: 3, allowedDomains: [] });
    const fetched = await store.getAgent(created.id);
    expect(fetched).toEqual(created);
  });

  it("returns undefined for an unknown agent id", async () => {
    expect(await store.getAgent("agt_does_not_exist")).toBeUndefined();
  });

  it("generates distinct ids for separate agents", async () => {
    const a = await store.createAgent({ name: "x", usdCap: 1, allowedDomains: [] });
    const b = await store.createAgent({ name: "y", usdCap: 1, allowedDomains: [] });
    expect(a.id).not.toBe(b.id);
  });
});

describe("MemoryStore — addSpend", () => {
  it("accumulates spend on an existing agent", async () => {
    const agent = await store.createAgent({ name: "spender", usdCap: 100, allowedDomains: [] });
    const after = await store.addSpend(agent.id, 1.25);
    expect(after?.spentUsd).toBe(1.25);

    const after2 = await store.addSpend(agent.id, 0.75);
    expect(after2?.spentUsd).toBe(2);
  });

  it("rounds to avoid floating-point drift", async () => {
    const agent = await store.createAgent({ name: "fp", usdCap: 100, allowedDomains: [] });
    await store.addSpend(agent.id, 0.1);
    const after = await store.addSpend(agent.id, 0.2);
    // 0.1 + 0.2 === 0.30000000000000004 in raw float; the store must round it.
    expect(after?.spentUsd).toBe(0.3);
  });

  it("returns undefined when the agent does not exist", async () => {
    expect(await store.addSpend("agt_missing", 1)).toBeUndefined();
  });

  it("persists the updated spend so a later getAgent reflects it", async () => {
    const agent = await store.createAgent({ name: "persist", usdCap: 100, allowedDomains: [] });
    await store.addSpend(agent.id, 4.2);
    const fetched = await store.getAgent(agent.id);
    expect(fetched?.spentUsd).toBe(4.2);
  });
});

describe("MemoryStore — appendAudit / listAudit", () => {
  it("appends an audit event with a generated id and timestamp", async () => {
    const agent = await store.createAgent({ name: "auditee", usdCap: 1, allowedDomains: [] });
    const ev = await store.appendAudit({ agentId: agent.id, type: "check_allow", decision: "allow" });
    expect(ev.id).toMatch(/^evt_/);
    expect(ev.ts).toBeTruthy();
    expect(ev.type).toBe("check_allow");
  });

  it("honors a caller-supplied timestamp", async () => {
    const agent = await store.createAgent({ name: "tsed", usdCap: 1, allowedDomains: [] });
    const ts = "2026-02-02T02:02:02.000Z";
    const ev = await store.appendAudit({ agentId: agent.id, type: "agent_created", ts });
    expect(ev.ts).toBe(ts);
  });

  it("returns events for a given agent newest-first", async () => {
    const agent = await store.createAgent({ name: "ordered", usdCap: 1, allowedDomains: [] });
    await store.appendAudit({ agentId: agent.id, type: "agent_created", ts: "2026-01-01T00:00:00.000Z" });
    await store.appendAudit({ agentId: agent.id, type: "check_allow", ts: "2026-01-02T00:00:00.000Z" });
    await store.appendAudit({ agentId: agent.id, type: "check_deny", ts: "2026-01-03T00:00:00.000Z" });

    const rows = await store.listAudit({ agentId: agent.id });
    expect(rows.map((r) => r.type)).toEqual(["check_deny", "check_allow", "agent_created"]);
  });

  it("filters by agentId", async () => {
    const a = await store.createAgent({ name: "a", usdCap: 1, allowedDomains: [] });
    const b = await store.createAgent({ name: "b", usdCap: 1, allowedDomains: [] });
    await store.appendAudit({ agentId: a.id, type: "check_allow" });
    await store.appendAudit({ agentId: b.id, type: "check_deny" });

    const rowsA = await store.listAudit({ agentId: a.id });
    expect(rowsA.every((r) => r.agentId === a.id)).toBe(true);
    expect(rowsA.length).toBe(1);
  });

  it("respects the limit option", async () => {
    const agent = await store.createAgent({ name: "limited", usdCap: 1, allowedDomains: [] });
    for (let i = 0; i < 5; i++) {
      await store.appendAudit({ agentId: agent.id, type: "check_allow" });
    }
    const rows = await store.listAudit({ agentId: agent.id, limit: 2 });
    expect(rows.length).toBe(2);
  });
});

describe("MemoryStore — listAgents", () => {
  it("includes every created agent", async () => {
    const a = await store.createAgent({ name: "first", usdCap: 1, allowedDomains: [] });
    const b = await store.createAgent({ name: "second", usdCap: 1, allowedDomains: [] });

    const ids = (await store.listAgents()).map((x) => x.id);
    expect(ids).toContain(a.id);
    expect(ids).toContain(b.id);
  });

  it("returns agents ordered newest-first by createdAt (non-increasing)", async () => {
    await store.createAgent({ name: "n1", usdCap: 1, allowedDomains: [] });
    await store.createAgent({ name: "n2", usdCap: 1, allowedDomains: [] });

    const all = await store.listAgents();
    for (let i = 1; i < all.length; i++) {
      // Each entry's createdAt must be >= the next one's (newest first).
      expect(all[i - 1].createdAt >= all[i].createdAt).toBe(true);
    }
  });
});
