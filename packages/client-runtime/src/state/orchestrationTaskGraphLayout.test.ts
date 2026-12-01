import { describe, expect, it } from "vite-plus/test";
import {
  centerOrchestrationTaskGraphLayers,
  layoutOrchestrationTaskGraph,
  layoutOrchestrationTaskGraphCanvas,
  TASK_GRAPH_BAND_GAP,
  TASK_GRAPH_COLUMN_GAP,
  TASK_GRAPH_ROW_GAP,
} from "./orchestrationTaskGraphLayout.ts";

describe("layoutOrchestrationTaskGraph", () => {
  it("returns an empty layout for empty input", () => {
    expect(layoutOrchestrationTaskGraph([])).toEqual({ layers: [], edges: [], cyclic: false });
  });

  it("puts independent nodes in one layer", () => {
    expect(
      layoutOrchestrationTaskGraph([
        { id: "b", dependsOnIds: [] },
        { id: "a", dependsOnIds: [] },
      ]),
    ).toEqual({ layers: [["b", "a"]], edges: [], cyclic: false });
  });

  it("lays out a linear chain even when dependents come first", () => {
    expect(
      layoutOrchestrationTaskGraph([
        { id: "c", dependsOnIds: ["b"] },
        { id: "b", dependsOnIds: ["a"] },
        { id: "a", dependsOnIds: [] },
      ]),
    ).toEqual({
      layers: [["a"], ["b"], ["c"]],
      edges: [
        { from: "b", to: "c" },
        { from: "a", to: "b" },
      ],
      cyclic: false,
    });
  });

  it("uses the longest path through a diamond with a shortcut", () => {
    expect(
      layoutOrchestrationTaskGraph([
        { id: "a", dependsOnIds: [] },
        { id: "b", dependsOnIds: ["a"] },
        { id: "c", dependsOnIds: ["a"] },
        { id: "d", dependsOnIds: ["a", "b", "c"] },
      ]),
    ).toEqual({
      layers: [["a"], ["b", "c"], ["d"]],
      edges: [
        { from: "a", to: "b" },
        { from: "a", to: "c" },
        { from: "a", to: "d" },
        { from: "b", to: "d" },
        { from: "c", to: "d" },
      ],
      cyclic: false,
    });
  });

  it("ignores unknown dependencies", () => {
    expect(
      layoutOrchestrationTaskGraph([
        { id: "a", dependsOnIds: ["missing"] },
        { id: "b", dependsOnIds: ["missing", "a"] },
      ]),
    ).toEqual({
      layers: [["a"], ["b"]],
      edges: [{ from: "a", to: "b" }],
      cyclic: false,
    });
  });

  it("puts cycles and their dependents after the resolved layers", () => {
    expect(
      layoutOrchestrationTaskGraph([
        { id: "downstream", dependsOnIds: ["b"] },
        { id: "a", dependsOnIds: ["b", "root"] },
        { id: "leaf", dependsOnIds: ["root"] },
        { id: "b", dependsOnIds: ["a"] },
        { id: "root", dependsOnIds: [] },
      ]),
    ).toEqual({
      layers: [["root"], ["leaf"], ["downstream", "a", "b"]],
      edges: [
        { from: "b", to: "downstream" },
        { from: "b", to: "a" },
        { from: "root", to: "a" },
        { from: "root", to: "leaf" },
        { from: "a", to: "b" },
      ],
      cyclic: true,
    });
  });

  it("keeps equal-depth nodes in input order when their dependencies resolve in another order", () => {
    expect(
      layoutOrchestrationTaskGraph([
        { id: "first", dependsOnIds: ["b"] },
        { id: "second", dependsOnIds: ["a"] },
        { id: "a", dependsOnIds: [] },
        { id: "b", dependsOnIds: [] },
      ]).layers,
    ).toEqual([
      ["a", "b"],
      ["first", "second"],
    ]);
  });
});

describe("centerOrchestrationTaskGraphLayers", () => {
  it("centers shorter layers and preserves order", () => {
    expect(centerOrchestrationTaskGraphLayers([["a", "b"], ["c"]], 76, 16)).toEqual([
      [
        { id: "a", y: 0 },
        { id: "b", y: 92 },
      ],
      [{ id: "c", y: 46 }],
    ]);
  });

  it("handles empty and single-layer inputs", () => {
    expect(centerOrchestrationTaskGraphLayers([], 76, 16)).toEqual([]);
    expect(centerOrchestrationTaskGraphLayers([["a", "b"]], 76, 16)).toEqual([
      [
        { id: "a", y: 0 },
        { id: "b", y: 92 },
      ],
    ]);
  });
});

it("routes orthogonal edges through distinct clear gutter lanes", async () => {
  const { routeOrchestrationTaskGraphEdges } = await import("./orchestrationTaskGraphLayout.ts");
  const cards = [
    { id: "a", x: 0, y: 56, width: 192, height: 76 },
    { id: "b", x: 248, y: 0, width: 192, height: 76 },
    { id: "c", x: 248, y: 112, width: 192, height: 76 },
  ];
  const paths = routeOrchestrationTaskGraphEdges(cards, [
    { from: "a", to: "b" },
    { from: "a", to: "c" },
  ]);
  expect(paths).toHaveLength(2);
  expect(paths[0]!.points[1]!.x).not.toBe(paths[1]!.points[1]!.x);
  for (const { points } of paths)
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1]!;
      const b = points[i]!;
      expect(a.x === b.x || a.y === b.y).toBe(true);
      for (const card of cards) {
        const intersects =
          a.x === b.x
            ? a.x > card.x &&
              a.x < card.x + card.width &&
              Math.max(a.y, b.y) > card.y &&
              Math.min(a.y, b.y) < card.y + card.height
            : a.y > card.y &&
              a.y < card.y + card.height &&
              Math.max(a.x, b.x) > card.x &&
              Math.min(a.x, b.x) < card.x + card.width;
        expect(intersects).toBe(false);
      }
    }
  expect(routeOrchestrationTaskGraphEdges([], [])).toEqual([]);
  expect(
    routeOrchestrationTaskGraphEdges(cards, [
      { from: "b", to: "c" },
      { from: "c", to: "b" },
    ]),
  ).toHaveLength(2);
});

describe("layoutOrchestrationTaskGraphCanvas", () => {
  it("orders bands newest first and keeps undated bands after dated ones", () => {
    const { bands, nodes } = layoutOrchestrationTaskGraphCanvas([
      { planId: "undated", nodes: [{ id: "u", dependsOnIds: [] }] },
      {
        planId: "old",
        createdAt: "2026-11-01T00:00:00.000Z",
        nodes: [{ id: "o", dependsOnIds: [] }],
      },
      {
        planId: "new",
        createdAt: "2026-11-02T00:00:00.000Z",
        nodes: [{ id: "n", dependsOnIds: [] }],
      },
    ]);
    expect(bands.map(({ planId }) => planId)).toEqual(["new", "old", "undated"]);
    expect(nodes.map(({ nodeId }) => nodeId)).toEqual(["n", "o", "u"]);
    expect(bands[0]!.y).toBe(0);
    expect(bands[1]!.y).toBe(bands[0]!.height + TASK_GRAPH_BAND_GAP);
  });

  it("orders cards newest first within a layer without changing layering", () => {
    const { nodes } = layoutOrchestrationTaskGraphCanvas([
      {
        planId: "plan",
        nodes: [
          { id: "root", dependsOnIds: [], createdAt: "2026-11-01T00:00:00.000Z" },
          { id: "undated", dependsOnIds: ["root"] },
          { id: "older", dependsOnIds: ["root"], createdAt: "2026-11-02T00:00:00.000Z" },
          { id: "newer", dependsOnIds: ["root"], createdAt: "2026-11-03T00:00:00.000Z" },
          { id: "leaf", dependsOnIds: ["older"], createdAt: "2026-11-04T00:00:00.000Z" },
        ],
      },
    ]);
    const column = (index: number) =>
      nodes
        .filter(({ column }) => column === index)
        .sort((a, b) => a.y - b.y)
        .map(({ nodeId }) => nodeId);
    expect(column(0)).toEqual(["root"]);
    expect(column(1)).toEqual(["newer", "older", "undated"]);
    expect(column(2)).toEqual(["leaf"]);
  });

  it("stacks three-column and one-column bands without overlapping cards", () => {
    const { bands, nodes, width, height, edges } = layoutOrchestrationTaskGraphCanvas([
      {
        planId: "first",
        nodes: [
          { id: "root", dependsOnIds: [] },
          { id: "middle", dependsOnIds: ["root"] },
          { id: "also-middle", dependsOnIds: ["root"] },
          { id: "leaf", dependsOnIds: ["middle"] },
        ],
      },
      {
        planId: "second",
        nodes: [{ id: "root", dependsOnIds: [] }],
      },
    ]);
    const [first, second] = bands;
    const [root, middle, alsoMiddle, leaf] = nodes;
    expect(bands.map(({ planId }) => planId)).toEqual(["first", "second"]);
    expect(nodes.map(({ planId, nodeId, column }) => [planId, nodeId, column])).toEqual([
      ["first", "root", 0],
      ["first", "middle", 1],
      ["first", "also-middle", 1],
      ["first", "leaf", 2],
      ["second", "root", 0],
    ]);
    expect(first!.width).toBe(3 * root!.width + 2 * TASK_GRAPH_COLUMN_GAP);
    expect(second!.width).toBe(root!.width);
    expect(second!.y).toBe(first!.y + first!.height + TASK_GRAPH_BAND_GAP);
    expect(width).toBe(first!.width);
    expect(height).toBe(second!.y + second!.height);
    expect(first!.height).toBe(middle!.height + TASK_GRAPH_ROW_GAP + alsoMiddle!.height);
    expect(root!.y + root!.height / 2).toBe(first!.y + first!.height / 2);
    expect(edges).toContainEqual({
      planId: "first",
      from: "middle",
      to: "leaf",
      start: { x: middle!.x + middle!.width, y: middle!.y + middle!.height / 2 },
      end: { x: leaf!.x, y: leaf!.y + leaf!.height / 2 },
    });
    for (const [index, a] of nodes.entries()) {
      for (const b of nodes.slice(index + 1)) {
        expect(
          a.x + a.width <= b.x ||
            b.x + b.width <= a.x ||
            a.y + a.height <= b.y ||
            b.y + b.height <= a.y,
        ).toBe(true);
      }
    }
  });

  it("gives every card the same height", () => {
    const { nodes, height } = layoutOrchestrationTaskGraphCanvas([
      {
        planId: "plan",
        nodes: [
          { id: "a", dependsOnIds: [] },
          { id: "b", dependsOnIds: ["a"] },
        ],
      },
    ]);
    expect(new Set(nodes.map((node) => node.height)).size).toBe(1);
    expect(height).toBe(nodes[0]!.height);
  });

  it("ignores dependencies that are unknown or only exist in another band", () => {
    const layout = layoutOrchestrationTaskGraphCanvas([
      { planId: "first", nodes: [{ id: "a", dependsOnIds: ["b", "missing"] }] },
      { planId: "second", nodes: [{ id: "b", dependsOnIds: ["a"] }] },
    ]);
    expect(layout.edges).toEqual([]);
    expect(layout.nodes.map(({ column }) => column)).toEqual([0, 0]);
    expect(layout.bands.map(({ cyclic }) => cyclic)).toEqual([false, false]);
  });

  it("marks only the band containing a cycle and still places its nodes", () => {
    const layout = layoutOrchestrationTaskGraphCanvas([
      {
        planId: "cycle",
        nodes: [
          { id: "a", dependsOnIds: ["b"] },
          { id: "b", dependsOnIds: ["a"] },
        ],
      },
      { planId: "independent", nodes: [{ id: "a", dependsOnIds: [] }] },
    ]);
    expect(layout.bands.map(({ cyclic }) => cyclic)).toEqual([true, false]);
    expect(layout.nodes.map(({ nodeId }) => nodeId)).toEqual(["a", "b", "a"]);
    expect(layout.edges.map(({ planId, from, to }) => [planId, from, to])).toEqual([
      ["cycle", "b", "a"],
      ["cycle", "a", "b"],
    ]);
  });

  it("returns an empty canvas for empty input", () => {
    expect(layoutOrchestrationTaskGraphCanvas([])).toEqual({
      bands: [],
      nodes: [],
      edges: [],
      width: 0,
      height: 0,
    });
  });
});

describe("bounded graph routing", () => {
  const cards = ["a", "b", "c"].map((id, i) => ({
    id,
    x: 8 + i * 40,
    y: 0,
    width: 20,
    height: 20,
  }));
  const bounds = { width: 116, height: 30 };

  it.each([
    ["a", "c"],
    ["c", "a"],
  ])("routes %s to %s around the middle card", async (from, to) => {
    const { routeOrchestrationTaskGraphEdges } = await import("./orchestrationTaskGraphLayout.ts");
    const [edge] = routeOrchestrationTaskGraphEdges(cards, [{ from, to }], bounds);
    const points = edge!.points;
    expect(points[0]).toEqual({ x: cards.find((c) => c.id === from)!.x + 20, y: 10 });
    expect(points.at(-1)).toEqual({ x: cards.find((c) => c.id === to)!.x, y: 10 });
    for (const [i, p] of points.entries()) {
      expect(p.x).toBeGreaterThanOrEqual(0);
      expect(p.x).toBeLessThanOrEqual(bounds.width);
      expect(p.y).toBeGreaterThanOrEqual(0);
      expect(p.y).toBeLessThanOrEqual(bounds.height);
      const prev = points[Math.max(0, i - 1)]!;
      expect(prev.x === p.x || prev.y === p.y).toBe(true);
      for (const c of cards) {
        expect(
          Math.max(prev.x, p.x) > c.x &&
            Math.min(prev.x, p.x) < c.x + c.width &&
            Math.max(prev.y, p.y) > c.y &&
            Math.min(prev.y, p.y) < c.y + c.height,
        ).toBe(false);
      }
    }
  });

  it("marks an edge blocked by a full-height card unrouted", async () => {
    const { routeOrchestrationTaskGraphEdges } = await import("./orchestrationTaskGraphLayout.ts");
    expect(
      routeOrchestrationTaskGraphEdges(cards, [{ from: "a", to: "c" }], { ...bounds, height: 20 }),
    ).toEqual([{ from: "a", to: "c", points: [], unrouted: true }]);
  });
});
