import type {
  deriveOrchestrationWorkspaceState,
  OrchestrationWorkspaceNode,
} from "@t3tools/client-runtime/state/orchestration-workspace";
import * as DateTime from "effect/DateTime";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import "../../index.css";
import { OrchestrationWorkspacePanel, TaskGraphView } from "./OrchestrationWorkspacePanel";

it("renders dependencies and selects graph nodes with the keyboard", async () => {
  const nodes = [
    { id: "a", code: "A", title: "First", status: "completed", dependsOnIds: [] },
    { id: "b", code: "B", title: "Second", status: "running", dependsOnIds: ["A"] },
  ] as unknown as OrchestrationWorkspaceNode[];
  const select = vi.fn();
  await using screen = await render(
    <TaskGraphView nodes={nodes} selectedNodeId={null} onSelect={select} />,
  );
  await expect.element(screen.getByRole("button", { name: "A: First" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "B: Second" })).toBeVisible();
  expect(document.querySelectorAll('[data-testid="task-graph-edge"]')).toHaveLength(1);
  const second = screen.getByRole("button", { name: "B: Second" });
  await second.click();
  expect(select).toHaveBeenCalledWith("b");
  await second.element().focus();
  await userEvent.keyboard("{Enter}");
  expect(select).toHaveBeenCalledTimes(2);
});

let forceUnrouted = false;
vi.mock(
  import("@t3tools/client-runtime/state/orchestration-task-graph-layout"),
  async (original) => {
    const actual = await original();
    return {
      ...actual,
      routeOrchestrationTaskGraphEdges: ((...args) =>
        actual
          .routeOrchestrationTaskGraphEdges(...args)
          .map((edge) =>
            forceUnrouted ? { ...edge, points: [], unrouted: true as const } : edge,
          )) satisfies typeof actual.routeOrchestrationTaskGraphEdges,
    };
  },
);

it("shows clear dashed stubs with a title for an unrouted dependency", async () => {
  forceUnrouted = true;
  try {
    const nodes = [
      { id: "a", code: "A", title: "First", status: "completed", dependsOnIds: [] },
      { id: "b", code: "B", title: "Second", status: "running", dependsOnIds: ["A"] },
    ] as unknown as OrchestrationWorkspaceNode[];
    await using screen = await render(
      <TaskGraphView nodes={nodes} selectedNodeId={null} onSelect={() => {}} />,
    );
    const canvas = screen.getByTestId("task-graph-canvas").element();
    const path = canvas.querySelector('[data-testid="task-graph-edge"]')!;
    expect(path).not.toBeNull();
    expect(path.getAttribute("stroke-dasharray")).toBeTruthy();
    expect(path.querySelector("title")?.textContent).toBe(
      "There is no clear path between these tasks.",
    );
    const coords = path.getAttribute("d")!.match(/[ML]|-?\d+(?:\.\d+)?/g)!;
    expect(coords).toHaveLength(12);
    const cards = [...canvas.querySelectorAll<HTMLElement>('[data-testid="task-graph-node"]')].map(
      (card) => ({
        x: parseFloat(card.style.left),
        y: parseFloat(card.style.top),
        width: parseFloat(card.style.width),
        height: parseFloat(card.style.height),
      }),
    );
    for (let i = 0; i < coords.length; i += 6) {
      expect(coords[i]).toBe("M");
      expect(coords[i + 3]).toBe("L");
      const x1 = Number(coords[i + 1]),
        y = Number(coords[i + 2]),
        x2 = Number(coords[i + 4]);
      expect(Number(coords[i + 5])).toBe(y);
      expect(Math.abs(x2 - x1)).toBeLessThanOrEqual(28);
      expect(Math.abs(x2 - x1)).toBeGreaterThan(0);
      for (const card of cards) {
        expect(
          y > card.y &&
            y < card.y + card.height &&
            Math.max(x1, x2) > card.x &&
            Math.min(x1, x2) < card.x + card.width,
        ).toBe(false);
      }
    }
    expect(Number(coords[1])).toBe(cards[0]!.x + cards[0]!.width);
    expect(Number(coords[10])).toBe(cards[1]!.x);
  } finally {
    forceUnrouted = false;
  }
});

const panelNodes = [
  {
    id: "a",
    code: "A",
    title: "First",
    status: "completed",
    dispatchState: "dispatched",
    dependsOnIds: [],
    dependenciesKnown: true,
    verificationEvidence: "All checks green",
    attemptCount: 2,
    attempts: [],
    assignedModel: { modelName: "Model One" },
    recommendation: { rationale: "Fits routine work" },
    usage: null,
    progress: null,
    output: null,
    error: null,
    childThreadId: null,
    subagentId: null,
    branch: null,
    worktreePath: null,
  },
  {
    id: "b",
    code: "B",
    title: "Second",
    status: "running",
    dispatchState: "dispatched",
    dependsOnIds: ["A"],
    dependenciesKnown: true,
    assignedModel: { modelName: "Model Two" },
    recommendation: { rationale: "Needs depth" },
    usage: null,
    progress: null,
    output: null,
    error: null,
    childThreadId: null,
    subagentId: null,
    branch: null,
    worktreePath: null,
  },
] as unknown as OrchestrationWorkspaceNode[];

let multiplePlans = false;
let datedRuns = false;
vi.mock(
  import("@t3tools/client-runtime/state/orchestration-workspace"),
  async (importOriginal) => ({
    ...(await importOriginal()),
    deriveOrchestrationWorkspaceState: (input: { planSteps: readonly { id: string }[] }) =>
      ({
        nodes: multiplePlans
          ? input.planSteps[0]?.id === "second"
            ? [panelNodes[1]]
            : [panelNodes[0]]
          : panelNodes,
        summary: { totalTasks: 2, plannedOnlyCount: 0, dispatchedCount: 2 },
      }) as unknown as ReturnType<typeof deriveOrchestrationWorkspaceState>,
  }),
);
vi.mock(import("../../state/entities"), async (importOriginal) => ({
  ...(await importOriginal()),
  useQuietThreadProjection: (() =>
    multiplePlans
      ? {
          projection: {
            plans: ["first", "second"].map((id) => ({
              id,
              runId: datedRuns ? `run-${id}` : null,
              kind: "todo_list",
              status: "active",
              orchestration: { maxConcurrent: 2, maxAttempts: 2 },
              steps: [{ id, text: id, orchestration: { attempts: [] } }],
            })),
            subagents: [],
            runs: datedRuns
              ? [
                  { id: "run-first", requestedAt: DateTime.makeUnsafe("2026-11-01T00:00:00.000Z") },
                  {
                    id: "run-second",
                    requestedAt: DateTime.makeUnsafe("2026-11-02T00:00:00.000Z"),
                  },
                ]
              : [],
          },
        }
      : null) as unknown as typeof import("../../state/entities").useQuietThreadProjection,
  useThreadRelationshipShells: () => [],
}));
vi.mock(import("../../state/environments"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentProviders: () => new Map(),
}));
vi.mock(import("../../state/use-atom-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomCommand: () => vi.fn(),
}));
vi.mock(import("@effect/atom-react"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomValue: () => true,
}));

const panelProps = {
  threadRef: { environmentId: "env", threadId: "thread" },
  environmentId: "env",
  composerDraftTarget: { kind: "thread" },
} as unknown as Parameters<typeof OrchestrationWorkspacePanel>[0];

it("defaults to the graph, toggles to the list, and shows task detail on selection", async () => {
  await using screen = await render(<OrchestrationWorkspacePanel {...panelProps} />);

  expect(document.querySelectorAll('[data-testid="task-graph-node"]')).toHaveLength(2);
  expect(document.querySelectorAll('[data-testid="task-graph-edge"]')).toHaveLength(1);
  await expect
    .element(screen.getByRole("button", { name: "Graph" }))
    .toHaveAttribute("aria-pressed", "true");

  await screen.getByRole("button", { name: "List" }).click();
  expect(document.querySelectorAll('[data-testid="task-graph-node"]')).toHaveLength(0);
  await expect.element(screen.getByText("Independent task")).toBeVisible();
  await expect.element(screen.getByText("Depends on: A")).toBeVisible();

  await screen.getByRole("button", { name: "Graph" }).click();
  await screen.getByRole("button", { name: /A: First/ }).click();
  const details = screen.getByRole("region", { name: "Task details" });
  await expect.element(details).toBeVisible();
  await expect.element(details.getByText("A: First")).toBeVisible();
  await expect.element(details.getByText("Verified")).toBeVisible();
  await expect.element(details.getByText("Independent task")).toBeVisible();
  await expect.element(details.getByText("All checks green")).toBeVisible();
  await expect.element(details.getByText("Model One")).toBeVisible();

  await screen.getByRole("button", { name: "Close details" }).click();
  expect(document.querySelector('[aria-label="Task details"]')).toBeNull();
});

it("shows all graph plans on a canvas that fills the panel", async () => {
  multiplePlans = true;
  try {
    await using screen = await render(
      <div style={{ height: 800, width: 500 }}>
        <OrchestrationWorkspacePanel {...panelProps} />
      </div>,
    );
    await expect.element(screen.getByRole("button", { name: /A: First/ })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: /B: Second/ })).toBeVisible();
    const canvas = screen.getByTestId("task-graph-canvas").element() as HTMLElement;
    expect(canvas.getBoundingClientRect().height).toBeGreaterThan(300);
    await screen.getByRole("button", { name: /B: Second/ }).click();
    await expect
      .element(screen.getByRole("region", { name: "Task details" }).getByText("B: Second"))
      .toBeVisible();
  } finally {
    multiplePlans = false;
  }
});

it("shows the newest plan's cards above the older plan's cards", async () => {
  multiplePlans = true;
  datedRuns = true;
  try {
    await using screen = await render(
      <div style={{ height: 800, width: 500 }}>
        <OrchestrationWorkspacePanel {...panelProps} />
      </div>,
    );
    const top = (name: RegExp) =>
      (screen.getByRole("button", { name }).element() as HTMLElement).getBoundingClientRect().top;
    await expect.element(screen.getByRole("button", { name: /A: First/ })).toBeVisible();
    expect(top(/B: Second/)).toBeLessThan(top(/A: First/));
  } finally {
    multiplePlans = false;
    datedRuns = false;
  }
});

it("does not render a task graph picker when a thread has several graph plans", async () => {
  multiplePlans = true;
  try {
    await using screen = await render(
      <div style={{ height: 800, width: 500 }}>
        <OrchestrationWorkspacePanel {...panelProps} />
      </div>,
    );
    await expect.element(screen.getByRole("button", { name: /A: First/ })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: /B: Second/ })).toBeVisible();
    expect(screen.getByRole("combobox", { name: "Task graph" }).elements()).toHaveLength(0);
    const canvas = screen.getByTestId("task-graph-canvas").element();
    expect(canvas.querySelectorAll('[data-testid="task-graph-node"]')).toHaveLength(2);
  } finally {
    multiplePlans = false;
  }
});

it("centers shorter graph layers and paints edges beneath cards", async () => {
  const nodes = [
    { id: "a", code: "A", title: "First", status: "completed", dependsOnIds: [] },
    { id: "b", code: "B", title: "Second", status: "completed", dependsOnIds: [] },
    { id: "c", code: "C", title: "Third", status: "running", dependsOnIds: ["A", "B"] },
  ] as unknown as OrchestrationWorkspaceNode[];
  await using screen = await render(
    <TaskGraphView nodes={nodes} selectedNodeId={null} onSelect={() => {}} />,
  );
  const top = (name: string) =>
    Number.parseFloat((screen.getByRole("button", { name }).element() as HTMLElement).style.top);
  expect(top("C: Third")).toBeCloseTo((top("A: First") + top("B: Second")) / 2);
  const edge = document.querySelector('[data-testid="task-graph-edge"]')!;
  const card = document.querySelector('[data-testid="task-graph-node"]')!;
  expect(edge.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it("keeps routed edges and cards in separate gutters", async () => {
  const { routeOrchestrationTaskGraphEdges } =
    await import("@t3tools/client-runtime/state/orchestration-task-graph-layout");
  const { TASK_GRAPH_COLUMN_GAP } = await import("./OrchestrationWorkspacePanel");
  const nodes = [
    { id: "a", code: "A", title: "First", status: "completed", dependsOnIds: [] },
    { id: "b", code: "B", title: "Second", status: "running", dependsOnIds: ["A"] },
    { id: "c", code: "C", title: "Third", status: "running", dependsOnIds: ["A"] },
  ] as unknown as OrchestrationWorkspaceNode[];
  await using screen = await render(
    <TaskGraphView nodes={nodes} selectedNodeId={null} onSelect={() => {}} />,
  );
  const elements = ["A: First", "B: Second", "C: Third"].map(
    (name) => screen.getByRole("button", { name }).element() as HTMLElement,
  );
  const rects = elements.map((element) => element.getBoundingClientRect());
  expect(rects[1]!.left - rects[0]!.right).toBeGreaterThanOrEqual(TASK_GRAPH_COLUMN_GAP);
  expect(rects[2]!.top).toBeGreaterThanOrEqual(rects[1]!.bottom);
  const cards = elements.map((element, i) => ({
    id: ["a", "b", "c"][i]!,
    x: parseFloat(element.style.left),
    y: parseFloat(element.style.top),
    width: rects[i]!.width,
    height: rects[i]!.height,
  }));
  const routes = routeOrchestrationTaskGraphEdges(cards, [
    { from: "a", to: "b" },
    { from: "a", to: "c" },
  ]);
  const paths = [...document.querySelectorAll('[data-testid="task-graph-edge"]')];
  expect(paths.map((path) => path.getAttribute("d"))).toEqual(
    routes.map(({ points }) => points.map((p, i) => `${i ? "L" : "M"} ${p.x} ${p.y}`).join(" ")),
  );
  for (const { points } of routes)
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1]!;
      const b = points[i]!;
      for (const card of cards)
        expect(
          a.x === b.x
            ? a.x > card.x &&
                a.x < card.x + card.width &&
                Math.max(a.y, b.y) > card.y &&
                Math.min(a.y, b.y) < card.y + card.height
            : a.y > card.y &&
                a.y < card.y + card.height &&
                Math.max(a.x, b.x) > card.x &&
                Math.min(a.x, b.x) < card.x + card.width,
        ).toBe(false);
    }
});

it("draws the shortcut and cycle within the SVG and clear of the cards", async () => {
  const nodes = [[], ["A"], ["A", "B"], ["E"], ["D"]].map((dependsOnIds, i) => {
    const code = String.fromCharCode(65 + i);
    return { ...panelNodes[0]!, id: code, code, dependsOnIds };
  });
  await using screen = await render(
    <TaskGraphView nodes={nodes} selectedNodeId={null} onSelect={() => {}} />,
  );
  const canvas = screen.getByTestId("task-graph-canvas").element();
  const svg = canvas.querySelector("svg")!;
  const bounds = svg.getBoundingClientRect();
  const cards = [...canvas.querySelectorAll('[data-testid="task-graph-node"]')].map((card) =>
    card.getBoundingClientRect(),
  );
  const paths = svg.querySelectorAll("path");
  expect(paths).toHaveLength(5);
  for (const path of paths) {
    const coords = path.getAttribute("d")!.trim().split(/\s+/);
    let previous: DOMPoint | undefined;
    for (let i = 0; i < coords.length; i += 3) {
      const point = new DOMPoint(Number(coords[i + 1]), Number(coords[i + 2])).matrixTransform(
        path.getScreenCTM()!,
      );
      expect(point.x).toBeGreaterThanOrEqual(bounds.left);
      expect(point.x).toBeLessThanOrEqual(bounds.right);
      expect(point.y).toBeGreaterThanOrEqual(bounds.top);
      expect(point.y).toBeLessThanOrEqual(bounds.bottom);
      if (previous) {
        expect(previous.x === point.x || previous.y === point.y).toBe(true);
        for (const card of cards) {
          expect(
            Math.max(previous.x, point.x) > card.left &&
              Math.min(previous.x, point.x) < card.right &&
              Math.max(previous.y, point.y) > card.top &&
              Math.min(previous.y, point.y) < card.bottom,
          ).toBe(false);
        }
      }
      previous = point;
    }
  }
});
