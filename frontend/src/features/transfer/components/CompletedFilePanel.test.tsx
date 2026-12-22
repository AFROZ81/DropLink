import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CompletedFileOwner } from "../engine/completedFileOwner";
import { isValidFileName } from "../model/transferContracts";
import { validateLinkContent } from "../model/contentValidation";
import { CompletedFilePanel } from "./CompletedFilePanel";
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

function ownerWithTwoFiles() {
  const owner = new CompletedFileOwner();
  for (const [transferId, fileName] of [["one", "safe.bin"], ["two", "safe.bin"]]) {
    const token = owner.reserve("session", transferId, 1);
    if (!token) throw new Error("expected reservation");
    owner.retainReserved(token, { blob: new Blob(["x"]), fileName, size: 1, chunkCount: 1 }, "Completed");
  }
  return owner;
}
function retainText(owner: CompletedFileOwner, transferId: string, kind: "Text" | "Link", value: string, status: "Pending" | "Completed" = "Completed") {
  const bytes = new TextEncoder().encode(value); const token = owner.reserveTextLink("session", transferId, kind, bytes.byteLength, value.length);
  if (!token || !owner.retainTextLinkReserved(token, { blob: new Blob([value]), fileName: "", size: bytes.byteLength, chunkCount: bytes.length ? 1 : 0,
    kind: kind.toLowerCase() as "text" | "link", text: value }, status)) throw new Error("could not retain synthetic text");
}

describe("CompletedFilePanel", () => {
  it("shows settled collection totals and downloads only on explicit action", () => {
    const owner = ownerWithTwoFiles();
    const create = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:synthetic");
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    render(<CompletedFilePanel owner={owner} />);
    expect(screen.getByRole("heading", { name: "Received content" })).toBeInTheDocument();
    expect(screen.getAllByText("safe.bin")).toHaveLength(2);
    expect(screen.getAllByRole("status")[0]).toHaveTextContent("Backend completion confirmed");
    expect(screen.getByText(/2 available items/)).toBeInTheDocument(); expect(create).not.toHaveBeenCalled();
    expect(screen.getByText(/Files: 2 of 5 slots · 2 bytes of 150.0 MiB retained or reserved · up to 100.0 MiB per file/)).toBeInTheDocument();
    expect(screen.getByText(/file memory budget is an estimate of 512.0 MiB and incoming file assembly uses a 4× estimate/)).toBeInTheDocument();
    expect(screen.getByText(/Actual browser memory use is not measured/)).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole("button", { name: "Download" })[0]!);
    expect(create).toHaveBeenCalledTimes(1); expect(click).toHaveBeenCalledTimes(1);
    expect(screen.getAllByRole("button", { name: "Download" })).toHaveLength(2);
    owner.dispose();
  });

  it("supports individual removal and clear all without affecting active reservations", () => {
    const owner = ownerWithTwoFiles(); const reservation = owner.reserve("session", "active", 2);
    render(<CompletedFilePanel owner={owner} />);
    fireEvent.click(screen.getAllByRole("button", { name: "Remove" })[0]!);
    expect(screen.getAllByText("safe.bin")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Clear all" }));
    expect(screen.queryByRole("heading", { name: "Received content" })).toBeNull();
    expect(owner.getSnapshot().reservedCount).toBe(1); expect(reservation).not.toBeNull(); owner.dispose();
  });

  it("restores the download button after initiation and revokes each URL at its bounded expiry", () => {
    vi.useFakeTimers(); const owner = ownerWithTwoFiles();
    const create = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:synthetic");
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    render(<CompletedFilePanel owner={owner} />);
    const buttons = screen.getAllByRole("button", { name: "Download" }); fireEvent.click(buttons[0]!);
    expect(buttons[0]).toBeEnabled(); expect(buttons[0]).toHaveTextContent("Download");
    expect(screen.getAllByRole("status")[0]).not.toHaveTextContent(/download complete/i);
    fireEvent.click(buttons[1]!); expect(click).toHaveBeenCalledTimes(2); expect(create).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(2); vi.advanceTimersByTime(60_000); expect(revoke).toHaveBeenCalledTimes(2); owner.dispose();
  });

  it("shows backend confirmed and unconfirmed distinctions without rendering native errors", () => {
    const owner = ownerWithTwoFiles(); const [first, second] = owner.getSnapshot().items;
    if (!first || !second) throw new Error("expected retained entries");
    owner.setBackendStatus(first.sessionId, first.transferId, "Completed");
    owner.setBackendStatus(second.sessionId, second.transferId, "Unconfirmed");
    render(<CompletedFilePanel owner={owner} />);
    expect(screen.getByText(/Backend completion confirmed/)).toBeInTheDocument();
    expect(screen.getByText(/Backend completion is unconfirmed/)).toBeInTheDocument();
    owner.dispose();
  });

  it("hides Pending content and Clear all preserves it while removing only visible settled files", () => {
    const owner = ownerWithTwoFiles();
    const pendingToken = owner.reserve("session", "pending-transfer", 1, "finishing.bin");
    if (!pendingToken) throw new Error("expected pending reservation");
    owner.retainReserved(pendingToken, { blob: new Blob(["x"]), fileName: "finishing.bin", size: 1, chunkCount: 1 }, "Pending");
    render(<CompletedFilePanel owner={owner} />);
    expect(screen.getAllByText("safe.bin")).toHaveLength(2);
    expect(screen.queryByText("finishing.bin")).toBeNull();
    expect(screen.getAllByRole("button", { name: "Download" })).toHaveLength(2);
    expect(screen.getByText((_content, element) => element?.textContent === "1 pending item is hidden until finalized and still counted against capacity.")).toBeInTheDocument();
    expect(screen.getByText(/Files: 3 of 5 slots/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Clear all" }));
    expect(owner.getSnapshot().items).toHaveLength(1);
    expect(owner.getSnapshot().items[0]).toMatchObject({ fileName: "finishing.bin", backendStatus: "Pending" });
    expect(owner.getSnapshot().retainedBytes).toBe(1);
    expect(screen.getByRole("heading", { name: "Received content" })).toBeInTheDocument();
    owner.dispose();
  });

  it("summarizes combined text and link capacity without presenting estimates as measurements", () => {
    const owner = new CompletedFileOwner();
    retainText(owner, "text-one", "Text", "hello");
    retainText(owner, "link-one", "Link", "https://example.test");
    const pending = owner.reserveTextLink("session", "pending-text", "Text", 4, 4);
    if (!pending) throw new Error("expected pending text reservation");
    render(<CompletedFilePanel owner={owner} />);
    expect(screen.getByText(/Text and links: 3 of 50 items · .* of 1 MiB retained or reserved · up to 30,000 bytes and 10,000 text units per item/)).toBeInTheDocument();
    expect(screen.getByText(/Pending items also use capacity/)).toBeInTheDocument();
    expect(screen.queryByText(/measured browser memory/i)).toBeNull();
    expect(screen.getByRole("button", { name: "Copy text" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy link" })).toBeInTheDocument();
    owner.dispose();
  });

  it("reveals a pending retained file once its authoritative status becomes Completed", () => {
    const owner = ownerWithTwoFiles();
    const token = owner.reserve("session", "promoted-transfer", 1, "new.bin");
    if (!token) throw new Error("expected reservation");
    owner.retainReserved(token, { blob: new Blob(["x"]), fileName: "new.bin", size: 1, chunkCount: 1 }, "Pending");
    render(<CompletedFilePanel owner={owner} />);
    expect(screen.queryByText("new.bin")).toBeNull();
    const pending = owner.getSnapshot().items.find((file) => file.transferId === "promoted-transfer");
    if (!pending) throw new Error("expected retained entry");
    act(() => owner.setBackendStatus(pending.sessionId, pending.transferId, "Completed"));
    expect(screen.getByText("new.bin")).toBeInTheDocument();
    expect(screen.getAllByText("new.bin")).toHaveLength(1);
    expect(screen.getAllByText("safe.bin")).toHaveLength(2);
    owner.dispose();
  });

  it("renders text and links as inert selectable text and copies only on explicit action", async () => {
    const owner = new CompletedFileOwner(); retainText(owner, "text", "Text", "line 1\n<not html>"); retainText(owner, "link", "Link", "https://example.test/a#b");
    const prior = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    render(<CompletedFilePanel owner={owner} />);
    expect(screen.getByText(/line 1/).textContent).toBe("line 1\n<not html>");
    expect(screen.getByText("https://example.test/a#b").closest("a")).toBeNull();
    expect(writeText).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Copy text" }));
    expect(await screen.findByText("Copied.")).toBeInTheDocument();
    expect(writeText).toHaveBeenCalledWith("line 1\n<not html>");
    fireEvent.click(screen.getByRole("button", { name: "Copy link" }));
    expect(writeText).toHaveBeenLastCalledWith("https://example.test/a#b");
    if (prior) Object.defineProperty(navigator, "clipboard", prior); else Reflect.deleteProperty(navigator, "clipboard");
    owner.dispose();
  });

  it("reports clipboard rejection and keeps the exact text available for manual copy", async () => {
    const owner = new CompletedFileOwner(); retainText(owner, "text", "Text", "");
    const prior = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    const writeText = vi.fn(async () => { throw new DOMException("denied", "NotAllowedError"); });
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    render(<CompletedFilePanel owner={owner} />);
    fireEvent.click(screen.getByRole("button", { name: "Copy text" }));
    expect(await screen.findByText(/Select the displayed text and copy it manually/)).toBeInTheDocument();
    expect(writeText).toHaveBeenCalledWith("");
    if (prior) Object.defineProperty(navigator, "clipboard", prior); else Reflect.deleteProperty(navigator, "clipboard");
    owner.dispose();
  });

  it("renders hostile-looking accepted text literally and keeps valid links inert", async () => {
    const owner = new CompletedFileOwner();
    const markup = '<script>synthetic()</script><img src="/never-fetch" onerror="synthetic()"><div onclick="synthetic()">text</div>';
    const http = "http://example.test/path";
    const https = "https://example.test/path?query=1#fragment";
    retainText(owner, "markup", "Text", markup);
    retainText(owner, "http", "Link", http);
    retainText(owner, "https", "Link", https);
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response());
    const prior = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });

    render(<CompletedFilePanel owner={owner} />);
    expect(screen.getByText(markup).textContent).toBe(markup);
    expect(document.querySelectorAll("script, img, div[onclick]")).toHaveLength(0);
    expect(screen.getByText(http).closest("a")).toBeNull();
    expect(screen.getByText(https).closest("a")).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
    expect(writeText).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Copy text" }));
    expect(await screen.findByText("Copied.")).toBeInTheDocument();
    expect(writeText).toHaveBeenCalledWith(markup);

    expect(validateLinkContent("javascript:alert(1)").valid).toBe(false);
    expect(validateLinkContent("data:text/html,<script>synthetic()</script>").valid).toBe(false);
    expect(validateLinkContent("https://user:pass@example.test/").valid).toBe(false);
    if (prior) Object.defineProperty(navigator, "clipboard", prior); else Reflect.deleteProperty(navigator, "clipboard");
    owner.dispose();
  });

  it("downloads only after an explicit action with neutral MIME and inert accepted filename text", () => {
    const owner = new CompletedFileOwner();
    const acceptedMarkupName = "note<svg onload=synthetic()>.txt";
    expect(isValidFileName(acceptedMarkupName)).toBe(true);
    for (const forbidden of ["../outside.txt", "folder\\outside.txt", "CON.txt", "bad\u0000name.txt"]) expect(isValidFileName(forbidden)).toBe(false);
    const token = owner.reserve("session", "named-file", 1, acceptedMarkupName);
    if (!token) throw new Error("expected reservation");
    owner.retainReserved(token, { blob: new Blob(["x"]), fileName: acceptedMarkupName, size: 1, chunkCount: 1 }, "Completed");
    const create = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:synthetic");
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    render(<CompletedFilePanel owner={owner} />);
    expect(screen.getByText(acceptedMarkupName).textContent).toBe(acceptedMarkupName);
    expect(document.querySelector("svg[onload]")).toBeNull();
    expect(create).not.toHaveBeenCalled();
    expect(click).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Download" }));
    expect(create).toHaveBeenCalledOnce();
    const downloadedBlob = create.mock.calls[0]?.[0] as Blob;
    expect(downloadedBlob.type).toBe("application/octet-stream");
    expect(click).toHaveBeenCalledOnce();
    owner.dispose();
  });
});
