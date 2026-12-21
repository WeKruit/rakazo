import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { SearchRequestProgress } from "./SearchRequestProgress";

vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: React.PropsWithChildren) => children,
  useLingui: () => ({ t: String.raw }),
}));

it("explains why reaching the target can leave must-haves unconfirmed", () => {
  const html = renderToStaticMarkup(
    <SearchRequestProgress
      progress={{ requestId: "request", target: 8, counted: 8, remaining: 0, stopped: false }}
    />,
  );
  expect(html).toContain("8 counted · target 8");
  expect(html).toContain("all must-haves confirmed");
  expect(html).toContain("any search grade");
  expect(html).toContain("unconfirmed");
  expect(html).toContain("explicitly require");
  expect(html).toContain("sources contradict a must-have");
  expect(html).not.toContain("Strong or Promising");
});
