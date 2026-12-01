import { expect, it } from "vite-plus/test";

import "~/index.css";

import { render } from "../../../test/render";
import { Button } from "./button";

it("renders the outline variant with a 2px border and keeps the default variant at 1px", async () => {
  await using screen = await render(
    <div>
      <Button variant="outline">Outline</Button>
      <Button>Default</Button>
    </div>,
    { router: false /* button styling does not involve navigation */ },
  );

  const outline = getComputedStyle(screen.getByRole("button", { name: "Outline" }).element());
  const standard = getComputedStyle(screen.getByRole("button", { name: "Default" }).element());

  expect(outline.borderTopWidth).toBe("2px");
  expect(outline.borderLeftWidth).toBe("2px");
  expect(standard.borderTopWidth).toBe("1px");
  expect(standard.borderLeftWidth).toBe("1px");
});
