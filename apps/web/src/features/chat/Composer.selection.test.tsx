// @vitest-environment jsdom
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { composerInput, pressEnter, type } from "./composer.test-support";
import { candidateReferenceText, Composer, type ComposerHandle } from "./Composer";

let root: Root;
let container: HTMLDivElement;

function renderComposer(...args: Parameters<typeof composerInput>) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const props = composerInput(...args);
  act(() => root.render(<Composer {...props} />));
  return container.querySelector("textarea")!;
}

function closeComposer() {
  act(() => root.unmount());
  container.remove();
}

afterEach(() => {
  closeComposer();
  localStorage.clear();
});

describe("Composer candidate selections", () => {
  it("keeps both references when the recruiter deletes only the trailing blank line", async () => {
    const ref = createRef<ComposerHandle>();
    const send = vi.fn().mockResolvedValue(true);
    const roleId = "role", draftKey = "group:comparison";
    const textarea = renderComposer(send, { ref, draftKey, selectionScope: { account: "account", roleId } });
    const text = candidateReferenceText({
      threadId: "thread", roleTitle: "Design", name: null, title: null, company: null, linkedinUrl: null, resumeUrl: null,
    });
    for (const key of ["a", "b"]) {
      act(() => ref.current!.insertContext({ draftKey, text, selection: { roleId, candidateKeys: [key] } }));
    }
    type(textarea, textarea.value.slice(0, -1));
    type(textarea, textarea.value + "Compare them");
    pressEnter(textarea);
    await act(async () => {});
    expect(send.mock.calls[0]?.[3]?.selection).toEqual({ roleId, candidateKeys: ["a", "b"] });
  });

  it("restores ordered selection fragments and retries the same draft across reload", async () => {
    const ref = createRef<ComposerHandle>();
    const send = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
    const draftKey = "group:selected";
    const props = { ref, draftKey, selectionScope: { account: "account", roleId: "role" } };
    const first = renderComposer(send, props);
    type(first, "Compare");
    for (const candidateKeys of [["b", "a"], ["a", "c"]])
      act(() => ref.current!.insertContext({ draftKey, text: "Avery", selection: { roleId: "role", candidateKeys } }));
    pressEnter(first);
    await act(async () => {});
    expect(send).toHaveBeenCalledWith("Compare\n\nAvery\n\nAvery", [], expect.any(String),
      { selection: { roleId: "role", candidateKeys: ["b", "a", "c"] } });
    closeComposer();
    const second = renderComposer(send, props);
    pressEnter(second);
    await act(async () => {});
    expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
  });

  it.each([[0, "b"], [5, "a"]] as const)("keeps only the untouched namesake after deletion at %s", async (caret, remaining) => {
    const ref = createRef<ComposerHandle>();
    const send = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
    const draftKey = "group:duplicates";
    const textarea = renderComposer(send, { ref, draftKey, selectionScope: { account: "account", roleId: "role" } });
    for (const key of ["a", "b"])
      act(() => ref.current!.insertContext({ draftKey, text: "Avery", selection: { roleId: "role", candidateKeys: [key] } }));
    pressEnter(textarea);
    await act(async () => {});
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "Avery");
      textarea.setSelectionRange(caret, caret);
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    pressEnter(textarea);
    await act(async () => {});
    expect(send.mock.calls[1]?.[2]).not.toBe(send.mock.calls[0]?.[2]);
    expect(send.mock.calls[1]?.[3]?.selection).toEqual({ roleId: "role", candidateKeys: [remaining] });
  });

  it("keeps the next namesake draft when the earlier selection is accepted", async () => {
    const ref = createRef<ComposerHandle>();
    let accept = (_ok: boolean) => {};
    const send = vi.fn().mockImplementationOnce(() => new Promise<boolean>(resolve => { accept = resolve; }))
      .mockResolvedValue(true);
    const draftKey = "group:replacement";
    const props = { draftKey, ref, selectionScope: { account: "account", roleId: "role" } };
    const textarea = renderComposer(send, props);
    const insert = (key: string) => act(() => ref.current!.insertContext({
      draftKey, text: "Avery", selection: { roleId: "role", candidateKeys: [key] },
    }));
    insert("first");
    pressEnter(textarea);
    insert("second");
    await act(async () => accept(true));
    expect(textarea.value).toBe("Avery");
    closeComposer();
    pressEnter(renderComposer(send, props));
    await act(async () => {});
    expect(send.mock.calls[1]?.[3]?.selection.candidateKeys).toEqual(["second"]);
  });

  it("keeps ordered namesake keys on the selected draft only", async () => {
    const ref = createRef<ComposerHandle>();
    const send = vi.fn().mockResolvedValue(true);
    const textarea = renderComposer(send, { ref, selectionScope: { account: "account", roleId: "role" } });
    const selection = { roleId: "role", candidateKeys: ["second", "first"] };
    const text = "Review Avery and Avery";
    const insert = () => act(() => ref.current?.insertContext({ draftKey: "bot:bot-1", text, selection }));
    insert();
    expect(textarea.value).toBe(text);
    pressEnter(textarea);
    await act(async () => {});
    expect(send).toHaveBeenCalledWith(text, [], expect.any(String), { selection });
    insert();
    type(textarea, "Different request");
    pressEnter(textarea);
    await act(async () => {});
    expect(send).toHaveBeenLastCalledWith("Different request", [], expect.any(String));
  });
});
