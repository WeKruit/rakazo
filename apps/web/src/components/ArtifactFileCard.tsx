import { i18n } from "@lingui/core";
import { t } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { ChatMarkdown } from "@rakazo/chat-ui/web-lazy";
import type { ThreadMessage } from "@rakazo/contracts";
import { ATTACHMENT_IMAGE_MIME_TYPES, DOCX_MIME_TYPE } from "@rakazo/contracts";
import { Button, Dialog, DialogClose, DialogContent, DialogTitle } from "@rakazo/ui-web";
import { Code2, Download, FileText, X } from "lucide-react";
import type { RefObject } from "react";
import { useEffect, useRef, useState } from "react";
import type { ArtifactTarget } from "../lib/artifact-open";
import { downloadArtifact, downloadArtifactBytes, fetchArtifactBytes } from "../lib/artifact-open";
import { rpc } from "../lib/rpc";
import { useObjectUrl } from "../lib/use-object-url";
import { errorText } from "../lib/user-error";
import { PdfViewer } from "./PdfViewer";
import { SandboxedHtmlViewer } from "./SandboxedHtmlViewer";

type ArtifactFileCardProps = {
  target: ArtifactTarget;
  artifactId: string;
  name: string;
  mimeType: string;
  size: number;
  preview?: Extract<ThreadMessage["blocks"][number], { kind: "file" }>["preview"];
};

const PREVIEWABLE_MIME_TYPES = new Set<string>([
  "text/markdown",
  "text/html",
  "text/csv",
  "application/pdf",
  DOCX_MIME_TYPE,
  ...ATTACHMENT_IMAGE_MIME_TYPES,
]);

export function isPreviewableFile(mimeType: string): boolean {
  return PREVIEWABLE_MIME_TYPES.has(mimeType);
}
const TEXT_MIME_TYPES = new Set(["text/markdown", "text/html", "text/csv"]);

export function ArtifactFileCard(props: ArtifactFileCardProps) {
  const { t } = useLingui();
  const preview = props.target.includeDiagnostics ? undefined : props.preview;
  const name = preview?.label ?? props.name;
  const previewable = Boolean(preview) || PREVIEWABLE_MIME_TYPES.has(props.mimeType);
  const previewButton = useRef<HTMLButtonElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const downloadKey = JSON.stringify([props.target, props.artifactId, props.name, props.mimeType]);
  const [downloadFailure, setDownloadError] = useState<{ key: string; message: string } | null>(
    null,
  );
  const downloadError =
    !preview && downloadFailure?.key === downloadKey ? downloadFailure.message : null;

  async function startDownload() {
    setDownloadError(null);
    try {
      await downloadArtifact(props.target, props.artifactId, props.name, props.mimeType);
    } catch {
      setDownloadError({
        key: downloadKey,
        message: t`Could not download ${props.name}. Try again.`,
      });
    }
  }

  // Files without an in-app preview (zip, JSON, …) use the same card; opening one downloads it.
  if (!previewable) {
    return (
      <div className="min-w-0 max-w-full wrap-anywhere">
        <button
          type="button"
          aria-label={t`Download ${props.name}`}
          onClick={() => void startDownload()}
          className="flex w-full min-w-0 max-w-full items-center gap-3 overflow-hidden rounded-2xl border border-border bg-card px-4 py-3 text-left text-foreground hover:bg-accent"
        >
          <span className="grid h-10 w-10 shrink-0 place-items-center rounded-[10px] bg-muted text-foreground">
            <FileText size={21} strokeWidth={1.8} />
          </span>
          <span className="min-w-0 flex-1">
            <span title={props.name} className="block truncate text-[14px] font-medium">
              {props.name}
            </span>
            <span className="mt-0.5 block text-[13px] text-muted-foreground">
              {formatBytes(props.size)}
            </span>
          </span>
          <Download size={19} strokeWidth={1.8} className="shrink-0 text-muted-foreground" />
        </button>
        {downloadError ? <DownloadError message={downloadError} /> : null}
      </div>
    );
  }

  return (
    <>
      <div className="min-w-0 max-w-full wrap-anywhere">
        <div className="flex min-w-0 max-w-full overflow-hidden rounded-2xl border border-border bg-card text-left text-foreground">
          <button
            ref={previewButton}
            type="button"
            aria-label={t`Preview ${preview?.label ?? props.name}`}
            disabled={preview?.source === null}
            onClick={() => setPreviewOpen(true)}
            className="flex min-w-0 flex-1 items-center gap-3 px-4 py-3 text-left hover:bg-accent"
          >
            <span className="grid h-10 w-10 shrink-0 place-items-center rounded-[10px] bg-muted text-foreground">
              {props.mimeType === "text/html" ? (
                <Code2 size={21} strokeWidth={1.8} />
              ) : (
                <FileText size={21} strokeWidth={1.8} />
              )}
            </span>
            <span className="min-w-0">
              <span title={name} className="block truncate text-[14px] font-medium">
                {name}
              </span>
              <span className="mt-0.5 block text-[13px] text-muted-foreground">
                {preview?.source === null ? (
                  <Trans>Source unavailable</Trans>
                ) : (
                  formatBytes(props.size)
                )}
              </span>
            </span>
          </button>
          {!preview ? (
            <button
              type="button"
              aria-label={t`Download ${props.name}`}
              title={t`Download ${props.name}`}
              onClick={() => void startDownload()}
              className="grid w-14 shrink-0 place-items-center border-l border-border text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <Download size={19} strokeWidth={1.8} />
            </button>
          ) : null}
        </div>
        {downloadError ? <DownloadError message={downloadError} /> : null}
      </div>
      <Dialog open={previewOpen} onOpenChange={setPreviewOpen}>
        <DialogContent
          showCloseButton={false}
          initialFocus={closeButton}
          finalFocus={previewButton}
          className="flex h-[min(88vh,900px)] w-[min(960px,94vw)] flex-col gap-0 overflow-hidden p-0 sm:max-w-none"
        >
          <FilePreview
            key={JSON.stringify([props.target, props.artifactId, preview])}
            {...props}
            name={name}
            preview={preview}
            closeButtonRef={closeButton}
          />
        </DialogContent>
      </Dialog>
    </>
  );
}

function FilePreview({
  target,
  artifactId,
  name,
  mimeType,
  preview,
  closeButtonRef,
}: ArtifactFileCardProps & { closeButtonRef: RefObject<HTMLButtonElement | null> }) {
  const { t } = useLingui();
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const state = useArtifactFile({ target, artifactId, mimeType, preview });

  return (
    <>
      <header className="flex h-14 shrink-0 items-center gap-1 border-b border-border px-5">
        <DialogTitle className="min-w-0 flex-1 truncate text-[14px] leading-5 font-medium text-foreground">
          {name}
        </DialogTitle>
        {!preview ? (
          <Button
            variant="ghost"
            size="icon-lg"
            className="rounded-full text-muted-foreground"
            aria-label={t`Download ${name}`}
            title={t`Download ${name}`}
            onClick={() =>
              void (async () => {
                setDownloadError(null);
                try {
                  if (state.status === "ready") downloadArtifactBytes(name, mimeType, state.bytes);
                  else await downloadArtifact(target, artifactId, name, mimeType);
                } catch {
                  setDownloadError(t`Could not download ${name}. Try again.`);
                }
              })()
            }
          >
            <Download />
          </Button>
        ) : null}
        <DialogClose
          ref={closeButtonRef}
          aria-label={t`Close preview`}
          render={
            <Button variant="ghost" size="icon-lg" className="rounded-full text-muted-foreground" />
          }
        >
          <X />
        </DialogClose>
      </header>
      {downloadError ? (
        <div className="shrink-0 px-5 pt-4">
          <DownloadError message={downloadError} />
        </div>
      ) : null}
      <div className="relative min-h-0 flex-1 overflow-y-auto">
        <ArtifactFileBody state={state} name={name} mimeType={mimeType} />
      </div>
    </>
  );
}

type ArtifactFileState =
  | { status: "loading" }
  | { status: "ready"; bytes: Uint8Array; text?: string; html?: string }
  | { status: "source"; text: string; start: number; end: number }
  | { status: "error"; reason: "source" | "word" | "text" | "load"; error?: unknown };

/** Loads one saved file for display; Word documents are converted to HTML in the browser. */
export function useArtifactFile({
  target,
  artifactId,
  mimeType,
  preview,
}: Pick<ArtifactFileCardProps, "target" | "artifactId" | "mimeType" | "preview">) {
  const [state, setState] = useState<ArtifactFileState>({ status: "loading" });
  const targetBotId = "botId" in target ? target.botId : undefined;
  const targetGroupId = "groupId" in target ? target.groupId : undefined;
  const includeDiagnostics = target.includeDiagnostics;

  useEffect(() => {
    let cancelled = false;
    if (preview) {
      if (!preview.source) {
        setState({ status: "error", reason: "source" });
      } else {
        void rpc.recruiting.readSource(preview.source).then(
          (source) => {
            if (cancelled) return;
            setState(
              source.kind === "text"
                ? { status: "source", text: source.text, start: source.start, end: source.end }
                : { status: "error", reason: "source" },
            );
          },
          () => {
            if (!cancelled) setState({ status: "error", reason: "source" });
          },
        );
      }
      return () => {
        cancelled = true;
      };
    }
    const artifactTarget: ArtifactTarget =
      targetBotId !== undefined ? { botId: targetBotId } : { groupId: targetGroupId! };
    void fetchArtifactBytes({ ...artifactTarget, includeDiagnostics }, artifactId)
      .then(async (bytes) => {
        if (cancelled) return;
        if (mimeType === DOCX_MIME_TYPE) {
          try {
            const html = await wordDocumentHtml(bytes);
            if (!cancelled) setState({ status: "ready", bytes, html });
          } catch {
            if (!cancelled)
              setState({ status: "error", reason: "word" });
          }
          return;
        }
        if (!TEXT_MIME_TYPES.has(mimeType)) {
          setState({ status: "ready", bytes });
          return;
        }
        try {
          const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
          setState({ status: "ready", bytes, text });
        } catch {
          setState({ status: "error", reason: "text" });
        }
      })
      .catch((error) => {
        if (cancelled) return;
        setState({
          status: "error",
          reason: "load",
          error,
        });
      });
    return () => {
      cancelled = true;
    };
  }, [artifactId, targetBotId, targetGroupId, includeDiagnostics, mimeType, preview]);
  return state;
}

async function wordDocumentHtml(bytes: Uint8Array): Promise<string> {
  // Deferred: the converter is only needed when someone opens a Word document.
  const { convertToHtml } = await import("mammoth");
  const arrayBuffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  const { value } = await convertToHtml({ arrayBuffer: arrayBuffer as ArrayBuffer });
  return `<style>body{font-family:system-ui,sans-serif;line-height:1.5;max-width:760px;margin:2rem auto;padding:0 1.5rem;color:#111}img{max-width:100%}table{border-collapse:collapse}td,th{border:1px solid #ddd;padding:4px 8px}</style>${value}`;
}

function ImageViewer({ bytes, mimeType, title }: { bytes: Uint8Array; mimeType: string; title: string }) {
  const url = useObjectUrl(bytes, mimeType);
  if (!url) return null;
  return <img src={url} alt={title} className="mx-auto max-w-full p-5" />;
}

/** The loaded file itself, as the preview dialog and inline viewers show it. */
export function ArtifactFileBody({
  state,
  name,
  mimeType,
}: {
  state: ArtifactFileState;
  name: string;
  mimeType: string;
}) {
  const { t } = useLingui();
  return (
    <>
        {state.status === "loading" ? (
          <div className="p-8 text-muted-foreground">
            <Trans>Loading preview…</Trans>
          </div>
        ) : state.status === "error" ? (
          <div className="m-5 rounded-xl border border-destructive/40 bg-destructive/10 px-4 py-3 text-destructive">
            {state.reason === "source"
              ? t`Source unavailable`
              : state.reason === "word"
                ? t`Could not show this document. Download it instead.`
                : state.reason === "text"
                  ? t`This file is not valid UTF-8 text.`
                  : errorText(state.error, t`Could not load this file.`)}
          </div>
        ) : state.status === "source" ? (
          <div className="p-5">
            <SourceText text={state.text} start={state.start} end={state.end} />
          </div>
        ) : mimeType === "text/html" && state.text !== undefined ? (
          <SandboxedHtmlViewer html={state.text} title={name} />
        ) : mimeType === "application/pdf" ? (
          <PdfViewer bytes={state.bytes} title={name} />
        ) : state.html !== undefined ? (
          <SandboxedHtmlViewer html={state.html} title={name} />
        ) : mimeType.startsWith("image/") ? (
          <ImageViewer bytes={state.bytes} mimeType={mimeType} title={name} />
        ) : mimeType === "text/csv" && state.text !== undefined ? (
          <pre className="whitespace-pre-wrap break-words p-5 font-mono text-sm text-foreground">
            {state.text}
          </pre>
        ) : state.text !== undefined ? (
          <article className="mx-auto w-full max-w-[760px] px-8 py-10 text-[16px] leading-7 text-foreground sm:px-12 sm:py-12">
            <ChatMarkdown>{state.text}</ChatMarkdown>
          </article>
        ) : null}
    </>
  );
}

export function SourceText({ text, start, end }: { text: string; start: number; end: number }) {
  const { t } = useLingui();
  return (
    <div className="space-y-1">
      <p className="text-xs text-muted-foreground">
        <Trans>Source text</Trans>
      </p>
      <pre
        role="document"
        aria-label={t`Source text`}
        className="whitespace-pre-wrap break-words font-sans text-sm leading-relaxed"
      >
        {text.slice(0, start)}
        {end > start ? (
          <mark className="bg-accent text-accent-foreground">{text.slice(start, end)}</mark>
        ) : null}
        {text.slice(end)}
      </pre>
    </div>
  );
}

function DownloadError({ message }: { message: string }) {
  return (
    <div role="alert" className="mt-2 text-left text-[13px] text-destructive">
      {message}
    </div>
  );
}

function formatBytes(size: number) {
  const locale = i18n.locale || "en";
  if (size < 1024) return t`${size} B`;
  const format = (value: number) =>
    new Intl.NumberFormat(locale, {
      minimumFractionDigits: 1,
      maximumFractionDigits: 1,
    }).format(value);
  if (size < 1024 * 1024) return t`${format(size / 1024)} KB`;
  return t`${format(size / (1024 * 1024))} MB`;
}
