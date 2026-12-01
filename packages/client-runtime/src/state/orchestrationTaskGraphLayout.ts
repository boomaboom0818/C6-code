export const TASK_GRAPH_COLUMN_GAP = 56;
export const TASK_GRAPH_ROW_GAP = 36;
export const TASK_GRAPH_BAND_GAP = 48;

const TASK_GRAPH_ROUTING_MARGIN = 12;
const TASK_GRAPH_CARD_WIDTH = 192;
const TASK_GRAPH_CARD_HEIGHT = 76;

export function layoutOrchestrationTaskGraph(
  nodes: ReadonlyArray<{ readonly id: string; readonly dependsOnIds: ReadonlyArray<string> }>,
): {
  readonly layers: ReadonlyArray<ReadonlyArray<string>>;
  readonly edges: ReadonlyArray<{ readonly from: string; readonly to: string }>;
  readonly cyclic: boolean;
} {
  const byId = new Map(
    nodes.map(({ id }) => [id, { dependents: new Array<string>(), remaining: 0, depth: 0 }]),
  );
  const edges: Array<{ from: string; to: string }> = [];
  for (const { id, dependsOnIds } of nodes) {
    const node = byId.get(id)!;
    for (const dependencyId of dependsOnIds) {
      const dependency = byId.get(dependencyId);
      if (!dependency) continue;
      dependency.dependents.push(id);
      node.remaining++;
      edges.push({ from: dependencyId, to: id });
    }
  }

  const ready = [...byId.values()].filter((node) => node.remaining === 0);
  for (const node of ready) {
    for (const dependentId of node.dependents) {
      const dependent = byId.get(dependentId)!;
      dependent.depth = Math.max(dependent.depth, node.depth + 1);
      dependent.remaining--;
      if (dependent.remaining === 0) ready.push(dependent);
    }
  }

  const layers: string[][] = [];
  const unresolved: string[] = [];
  for (const [id, node] of byId) {
    if (node.remaining > 0) {
      unresolved.push(id);
    } else {
      (layers[node.depth] ??= []).push(id);
    }
  }

  const cyclic = unresolved.length > 0;
  if (cyclic) layers.push(unresolved);
  return { layers, edges, cyclic };
}

export function centerOrchestrationTaskGraphLayers(
  layers: ReadonlyArray<ReadonlyArray<string>>,
  cardHeight: number,
  gap: number,
): ReadonlyArray<ReadonlyArray<{ readonly id: string; readonly y: number }>> {
  const tallest = Math.max(0, ...layers.map((layer) => layer.length));
  const step = cardHeight + gap;
  return layers.map((layer) =>
    layer.map((id, row) => ({ id, y: ((tallest - layer.length) * step) / 2 + row * step })),
  );
}

type GraphCard = {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
};
type GraphEdge = { readonly from: string; readonly to: string };
type GraphPoint = { readonly x: number; readonly y: number };

type TaskGraphBand = {
  readonly planId: string;
  readonly createdAt?: string | null | undefined;
  readonly nodes: ReadonlyArray<{
    readonly id: string;
    readonly dependsOnIds: ReadonlyArray<string>;
    readonly createdAt?: string | null | undefined;
  }>;
};
type GraphBounds = Omit<GraphCard, "id">;
type CanvasBand = GraphBounds & { readonly planId: string; readonly cyclic: boolean };
type CanvasNode = GraphBounds & {
  readonly nodeId: string;
  readonly planId: string;
  readonly column: number;
};
type CanvasEdge = GraphEdge & {
  readonly planId: string;
  readonly start: GraphPoint;
  readonly end: GraphPoint;
};

function newestFirst<T>(
  items: ReadonlyArray<T>,
  createdAt: (item: T) => string | null | undefined,
) {
  const time = (item: T) => {
    const parsed = Date.parse(createdAt(item) ?? "");
    return Number.isNaN(parsed) ? null : parsed;
  };
  return items
    .map((item) => ({ item, time: time(item) }))
    .sort((a, b) =>
      a.time === null || b.time === null
        ? Number(a.time === null) - Number(b.time === null)
        : b.time - a.time,
    )
    .map(({ item }) => item);
}

export function layoutOrchestrationTaskGraphCanvas(unorderedBands: ReadonlyArray<TaskGraphBand>) {
  const bands = newestFirst(unorderedBands, (band) => band.createdAt);
  const bandBounds: CanvasBand[] = [];
  const nodes: CanvasNode[] = [];
  const edges: CanvasEdge[] = [];
  let width = 0;
  let height = 0;

  for (const { planId, nodes: bandNodes } of bands) {
    const unordered = layoutOrchestrationTaskGraph(bandNodes);
    const createdAtById = new Map(bandNodes.map((node) => [node.id, node.createdAt]));
    const graph = {
      ...unordered,
      layers: unordered.layers.map((layer) => newestFirst(layer, (id) => createdAtById.get(id))),
    };
    const bandY = height + (bandBounds.length === 0 ? 0 : TASK_GRAPH_BAND_GAP);
    const columnById = new Map(
      graph.layers.flatMap((layer, i) => layer.map((id) => [id, i] as const)),
    );
    const margin = graph.edges.some(
      ({ from, to }) => columnById.get(to)! !== columnById.get(from)! + 1,
    )
      ? TASK_GRAPH_ROUTING_MARGIN
      : 0;
    const bandWidth =
      2 * margin +
      Math.max(
        0,
        graph.layers.length * (TASK_GRAPH_CARD_WIDTH + TASK_GRAPH_COLUMN_GAP) -
          TASK_GRAPH_COLUMN_GAP,
      );
    let bandHeight = 0;
    const layers = graph.layers.map((layer, column) => {
      let y = 0;
      const x = margin + column * (TASK_GRAPH_CARD_WIDTH + TASK_GRAPH_COLUMN_GAP);
      const cards = layer.map((nodeId) => {
        const card = {
          nodeId,
          planId,
          column,
          x,
          y,
          width: TASK_GRAPH_CARD_WIDTH,
          height: TASK_GRAPH_CARD_HEIGHT,
        };
        y += TASK_GRAPH_CARD_HEIGHT + TASK_GRAPH_ROW_GAP;
        return card;
      });
      const layerHeight = y - TASK_GRAPH_ROW_GAP;
      bandHeight = Math.max(bandHeight, layerHeight);
      return { cards, layerHeight };
    });

    const positions = new Map<string, CanvasNode>();
    for (const { cards, layerHeight } of layers) {
      const offset = bandY + margin + (bandHeight - layerHeight) / 2;
      for (const card of cards) {
        const position = { ...card, y: card.y + offset };
        positions.set(card.nodeId, position);
        nodes.push(position);
      }
    }

    for (const { from, to } of graph.edges) {
      const source = positions.get(from)!;
      const target = positions.get(to)!;
      edges.push({
        planId,
        from,
        to,
        start: { x: source.x + source.width, y: source.y + source.height / 2 },
        end: { x: target.x, y: target.y + target.height / 2 },
      });
    }

    bandHeight += 2 * margin;
    bandBounds.push({
      planId,
      x: 0,
      y: bandY,
      width: bandWidth,
      height: bandHeight,
      cyclic: graph.cyclic,
    });
    width = Math.max(width, bandWidth);
    height = bandY + bandHeight;
  }

  return { bands: bandBounds, nodes, edges, width, height };
}

function gutterCenters(boundaries: number[], extent: number) {
  const sorted = [...new Set([0, ...boundaries.filter((p) => p > 0 && p < extent), extent])].sort(
    (a, b) => a - b,
  );
  return sorted.slice(1).map((high, i) => (sorted[i]! + high) / 2);
}

export function routeOrchestrationTaskGraphEdges(
  cards: ReadonlyArray<GraphCard>,
  edges: ReadonlyArray<GraphEdge>,
  bounds = {
    width: cards.reduce((max, c) => Math.max(max, c.x + c.width), 0),
    height: cards.reduce((max, c) => Math.max(max, c.y + c.height), 0),
  },
): ReadonlyArray<
  GraphEdge & { readonly points: ReadonlyArray<GraphPoint>; readonly unrouted?: true }
> {
  const byId = new Map(cards.map((card) => [card.id, card]));
  const columns = [...new Set(cards.map((card) => card.x))].sort((a, b) => a - b);
  const groups = new Map<number, number>();
  for (const edge of edges) {
    const source = byId.get(edge.from);
    if (source) groups.set(source.x, (groups.get(source.x) ?? 0) + 1);
  }
  const used = new Map<number, number>();
  const xGutters = gutterCenters(
    cards.flatMap((c) => [c.x, c.x + c.width]),
    bounds.width,
  );
  const yGutters = gutterCenters(
    cards.flatMap((c) => [c.y, c.y + c.height]),
    bounds.height,
  );
  return edges.flatMap((edge) => {
    const source = byId.get(edge.from);
    const target = byId.get(edge.to);
    if (!source || !target) return [];
    const index = used.get(source.x) ?? 0;
    used.set(source.x, index + 1);
    const next =
      columns.find((x) => x > source.x) ?? source.x + source.width + TASK_GRAPH_COLUMN_GAP;
    const lane =
      source.x +
      source.width +
      ((next - source.x - source.width) * (index + 1)) / ((groups.get(source.x) ?? 1) + 1);
    const start = { x: source.x + source.width, y: source.y + source.height / 2 };
    const end = { x: target.x, y: target.y + target.height / 2 };
    const inside = (p: GraphPoint) =>
      p.x >= 0 && p.x <= bounds.width && p.y >= 0 && p.y <= bounds.height;
    const clear = (a: GraphPoint, b: GraphPoint) =>
      cards.every((card) =>
        a.x === b.x
          ? !(
              a.x >= card.x &&
              a.x <= card.x + card.width &&
              Math.max(a.y, b.y) > card.y &&
              Math.min(a.y, b.y) < card.y + card.height
            )
          : !(
              a.y >= card.y &&
              a.y <= card.y + card.height &&
              Math.max(a.x, b.x) > card.x &&
              Math.min(a.x, b.x) < card.x + card.width
            ),
      );
    const direct = [start, { x: lane, y: start.y }, { x: lane, y: end.y }, end];
    if (
      target.x === next &&
      direct.every((point, i) => inside(point) && (i === 0 || clear(direct[i - 1]!, point)))
    )
      return [{ ...edge, points: direct }];

    const unrouted = { ...edge, points: [], unrouted: true as const };
    if (!inside(start) || !inside(end)) return [unrouted];
    const xs = [...new Set([...xGutters, start.x, end.x])].sort((a, b) => a - b);
    const ys = [...new Set([...yGutters, start.y, end.y])].sort((a, b) => a - b);
    const first = ys.indexOf(start.y) * xs.length + xs.indexOf(start.x);
    const last = ys.indexOf(end.y) * xs.length + xs.indexOf(end.x);
    const pointAt = (index: number) => ({
      x: xs[index % xs.length]!,
      y: ys[Math.floor(index / xs.length)]!,
    });
    const queue = [first];
    const parent = new Map([[first, -1]]);
    for (const current of queue) {
      if (current === last) {
        const points = [];
        for (let i = last; i !== -1; i = parent.get(i)!) points.push(pointAt(i));
        return [{ ...edge, points: points.reverse() }];
      }
      const x = current % xs.length;
      const p = pointAt(current);
      for (const nextIndex of [
        x > 0 ? current - 1 : -1,
        x + 1 < xs.length ? current + 1 : -1,
        current - xs.length,
        current + xs.length,
      ]) {
        if (nextIndex < 0 || nextIndex >= xs.length * ys.length || parent.has(nextIndex)) continue;
        if (clear(p, pointAt(nextIndex))) {
          parent.set(nextIndex, current);
          queue.push(nextIndex);
        }
      }
    }
    return [unrouted];
  });
}
