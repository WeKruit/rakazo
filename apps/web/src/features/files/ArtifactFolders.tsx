import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { FolderClosed } from "lucide-react";
import { Link } from "react-router-dom";
import { formatRelativeTime } from "../../shared/relative-time";

export type ArtifactFolder = {
  groupId: string | null;
  name: string | null;
  archived: boolean;
  fileCount: number;
  lastAt: string;
};

/** The top of Files: one folder per role, then the files outside any role. */
export function FolderPane({
  folders,
  loadError,
  viewMode,
  query,
}: {
  folders: ArtifactFolder[] | null;
  loadError: string | null;
  viewMode: "grid" | "list";
  query: string;
}) {
  const { t } = useLingui();
  if (folders === null) {
    return (
      <div className="grid flex-1 place-items-center text-sm text-muted-foreground/80">
        {loadError ?? <Trans>Loading…</Trans>}
      </div>
    );
  }
  const needle = query.trim().toLowerCase();
  const shown = folders
    .map((folder) => ({ ...folder, label: folder.name ?? t`Other files` }))
    .filter((folder) => !needle || folder.label.toLowerCase().includes(needle));
  // Current roles, then the files outside any role; archived roles get their own section.
  const current = shown
    .filter((folder) => !folder.archived)
    .sort((a, b) => Number(a.groupId === null) - Number(b.groupId === null));
  const archived = shown.filter((folder) => folder.archived);
  if (shown.length === 0) {
    return (
      <div className="grid flex-1 place-items-center text-sm text-muted-foreground/80">
        <Trans>No files yet.</Trans>
      </div>
    );
  }
  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
      <FolderList folders={current} viewMode={viewMode} />
      {archived.length > 0 ? (
        <section className="mt-8">
          <h2 className="mb-3 text-[13px] font-medium text-muted-foreground">
            <Trans>Archived roles</Trans>
          </h2>
          <FolderList folders={archived} viewMode={viewMode} />
        </section>
      ) : null}
    </div>
  );
}

function FolderList({
  folders,
  viewMode,
}: {
  folders: Array<ArtifactFolder & { label: string }>;
  viewMode: "grid" | "list";
}) {
  if (folders.length === 0) return null;
  const href = (folder: ArtifactFolder) =>
    `/app/artifacts?folder=${encodeURIComponent(folder.groupId ?? "none")}`;
  return viewMode === "grid" ? (
    <div className="grid grid-cols-[repeat(auto-fill,minmax(260px,1fr))] gap-4">
      {folders.map((folder) => (
        <Link
          key={folder.groupId ?? "none"}
          to={href(folder)}
          className="flex flex-col gap-4 rounded-2xl border border-border bg-card p-4 text-foreground hover:bg-accent/40"
        >
          <span className="grid h-9 w-9 place-items-center rounded-[10px] bg-accent text-accent-foreground">
            <FolderClosed size={18} strokeWidth={1.75} aria-hidden="true" />
          </span>
          <div className="min-w-0">
            <div className="line-clamp-2 text-[15px] font-semibold">{folder.label}</div>
          </div>
          <FolderMeta folder={folder} />
        </Link>
      ))}
    </div>
  ) : (
    <div className="flex flex-col divide-y divide-border overflow-hidden rounded-xl border border-border">
      {folders.map((folder) => (
        <Link
          key={folder.groupId ?? "none"}
          to={href(folder)}
          className="flex items-center gap-3 px-4 py-3 hover:bg-accent/40"
        >
          <FolderClosed
            size={16}
            strokeWidth={1.75}
            className="shrink-0 text-muted-foreground"
            aria-hidden="true"
          />
          <span className="min-w-0 flex-1 truncate text-[14px] font-medium">{folder.label}</span>
          <FolderMeta folder={folder} />
        </Link>
      ))}
    </div>
  );
}

function FolderMeta({ folder }: { folder: ArtifactFolder }) {
  const count = folder.fileCount;
  return (
    <div className="mt-auto flex shrink-0 items-center gap-2 text-[12px] text-muted-foreground">
      <span>
        <Plural value={count} one="# file" other="# files" />
      </span>
      <span aria-hidden="true">·</span>
      <span>{formatRelativeTime(folder.lastAt)}</span>
    </div>
  );
}
