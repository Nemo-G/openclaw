import { describe, expect, it } from "vitest";
import { renderDagAscii, renderDagCompact, renderDag, renderWatchLine } from "./render-dag.js";

const DIAMOND_TASK = {
  id: "task-001-aaaa-bbbb-cccc",
  title: "Review unchecked-in code",
  status: "running" as const,
  createdAt: 1000000,
  updatedAt: 1000100,
  nodes: {
    scan: {
      nodeId: "scan",
      roleId: "scanner",
      targetId: "local",
      task: "scan the code",
      status: "done",
      startedAt: 1000010,
      completedAt: 1000032,
    },
    "review-impl": {
      nodeId: "review-impl",
      roleId: "impl-reviewer",
      targetId: "local",
      task: "review implementation",
      status: "running",
      startedAt: 1000033,
    },
    "review-integration": {
      nodeId: "review-integration",
      roleId: "integration-reviewer",
      targetId: "local",
      task: "review integration",
      status: "running",
      startedAt: 1000033,
    },
    verdict: {
      nodeId: "verdict",
      roleId: "verdict-writer",
      targetId: "local",
      task: "give verdict",
      status: "queued",
    },
  },
  edges: [
    { from: "scan", to: "review-impl" },
    { from: "scan", to: "review-integration" },
    { from: "review-impl", to: "verdict" },
    { from: "review-integration", to: "verdict" },
  ],
};

describe("renderDagAscii", () => {
  it("renders a diamond DAG with task header", () => {
    const output = renderDagAscii(DIAMOND_TASK);
    expect(output).toContain("task-001");
    expect(output).toContain("Review unchecked-in code");
    expect(output).toContain("scan");
    expect(output).toContain("review-impl");
    expect(output).toContain("review-integration");
    expect(output).toContain("verdict");
  });

  it("shows status icons for each node", () => {
    const output = renderDagAscii(DIAMOND_TASK);
    expect(output).toContain("\u2713"); // done checkmark
    expect(output).toContain("\u25CF"); // running bullet
    expect(output).toContain("\u25CB"); // queued circle
  });

  it("produces three layers for the diamond DAG", () => {
    const output = renderDagAscii(DIAMOND_TASK);
    const lines = output.split("\n");
    const boxTopLines = lines.filter((l) => l.includes("\u250C"));
    expect(boxTopLines.length).toBe(3);
  });

  it("renders a single-node task", () => {
    const singleNode = {
      id: "single-001",
      title: "Single node task",
      status: "done",
      createdAt: 1000000,
      updatedAt: 1000010,
      nodes: {
        only: {
          nodeId: "only",
          roleId: "worker",
          targetId: "local",
          task: "do it",
          status: "done",
          startedAt: 1000000,
          completedAt: 1000010,
        },
      },
      edges: [],
    };
    const output = renderDagAscii(singleNode);
    expect(output).toContain("only");
    expect(output).toContain("\u2713");
    expect(output).not.toContain("\u25BC"); // no arrows for single node
  });
});

describe("renderDagCompact", () => {
  it("renders a table header with NODE, STATUS, etc.", () => {
    const output = renderDagCompact(DIAMOND_TASK);
    expect(output).toContain("NODE");
    expect(output).toContain("STATUS");
    expect(output).toContain("DURATION");
    expect(output).toContain("ROLE");
    expect(output).toContain("DEPENDS ON");
  });

  it("includes all node IDs in the output", () => {
    const output = renderDagCompact(DIAMOND_TASK);
    expect(output).toContain("scan");
    expect(output).toContain("review-impl");
    expect(output).toContain("review-integration");
    expect(output).toContain("verdict");
  });

  it("shows the task header", () => {
    const output = renderDagCompact(DIAMOND_TASK);
    expect(output).toContain("task-001");
    expect(output).toContain("Review unchecked-in code");
  });
});

describe("renderDag", () => {
  it("uses ASCII DAG for <= 10 nodes", () => {
    const output = renderDag(DIAMOND_TASK, false);
    expect(output).toContain("\u250C"); // box drawing char = ASCII DAG
    expect(output).not.toContain("NODE"); // not compact header
  });

  it("uses compact table when --compact is true", () => {
    const output = renderDag(DIAMOND_TASK, true);
    expect(output).toContain("NODE");
    expect(output).toContain("DEPENDS ON");
  });

  it("auto-falls back to compact for > 10 nodes", () => {
    const manyNodes: Record<string, typeof DIAMOND_TASK.nodes.scan> = {};
    for (let i = 0; i < 12; i++) {
      manyNodes[`node-${i}`] = {
        nodeId: `node-${i}`,
        roleId: "worker",
        targetId: "local",
        task: "work",
        status: "queued",
      };
    }
    const largeTask = {
      ...DIAMOND_TASK,
      nodes: manyNodes,
      edges: [],
    };
    const output = renderDag(largeTask, false);
    expect(output).toContain("NODE");
    expect(output).toContain("DEPENDS ON");
  });
});

describe("renderWatchLine", () => {
  it("renders a status transition", () => {
    const line = renderWatchLine({
      nodeId: "scan",
      prevStatus: "queued",
      newStatus: "running",
    });
    expect(line).toContain("scan");
    expect(line).toContain("queued");
    expect(line).toContain("running");
    expect(line).toContain("\u2192"); // arrow
  });

  it("shows result preview when node completes", () => {
    const line = renderWatchLine({
      nodeId: "scan",
      prevStatus: "running",
      newStatus: "done",
      result: "Found 3 changed files in the workspace.",
      startedAt: 1000000,
      completedAt: 1000022,
    });
    expect(line).toContain("done");
    expect(line).toContain("result:");
    expect(line).toContain("Found 3 changed files");
  });

  it("shows error when node fails", () => {
    const line = renderWatchLine({
      nodeId: "scan",
      prevStatus: "running",
      newStatus: "error",
      lastError: "Connection refused",
    });
    expect(line).toContain("error:");
    expect(line).toContain("Connection refused");
  });

  it("truncates long results to 200 chars", () => {
    const longResult = "x".repeat(300);
    const line = renderWatchLine({
      nodeId: "scan",
      prevStatus: "running",
      newStatus: "done",
      result: longResult,
    });
    expect(line).toContain("...");
    expect(line.length).toBeLessThan(longResult.length);
  });
});
