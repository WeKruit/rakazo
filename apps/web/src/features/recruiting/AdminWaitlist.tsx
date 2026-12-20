import { Trans, useLingui } from "@lingui/react/macro";
import type { AdminWaitlistOutput, AdminWaitlistStatus } from "@rakazo/contracts";
import { Button, Input, NativeSelect, NativeSelectOption } from "@rakazo/ui-web";
import { useState } from "react";
import { ListPager } from "../../shared/components/ListPager";
import { rpc } from "../../shared/rpc";
import { errorText } from "../../shared/user-error";
import { RetryNotice } from "./RetryNotice";
import { TabLoading, useKeyedRead } from "./shared";

const PAGE_SIZE = 50;

/**
 * People who asked for an account while signup is closed to a list. Approving one lets that
 * address create its account and emails them that they can. Staff can also approve an address
 * that never asked. The server refuses every read and approval for accounts that are not staff.
 */
export function AdminWaitlist({
  accountKey,
  refreshSignal,
}: {
  accountKey: string;
  refreshSignal: number;
}) {
  const { t } = useLingui();
  const [status, setStatus] = useState<AdminWaitlistStatus>("waiting");
  const [page, setPage] = useState(0);
  const [reload, setReload] = useState(0);
  const [address, setAddress] = useState("");
  const [result, setResult] = useState<string | null>(null);
  const key = JSON.stringify([accountKey, status, page]);
  const { data, loading, failed } = useKeyedRead<AdminWaitlistOutput>(
    key,
    (signal) =>
      rpc.admin.waitlist(
        { status, limit: PAGE_SIZE, ...(page ? { cursor: String(page * PAGE_SIZE) } : {}) },
        { signal },
      ),
    { key: `admin-waitlist:${key}` },
    [reload, refreshSignal],
  );
  const approve = async (email: string) => {
    setResult(null);
    try {
      const { entry, notified } = await rpc.admin.approveWaitlist({ email });
      setResult(
        notified ? t`Approved ${entry.email} and emailed them` : t`Approved ${entry.email}`,
      );
      if (email === address.trim()) setAddress("");
      setReload((value) => value + 1);
    } catch (error) {
      setResult(errorText(error));
    }
  };
  const rows = data?.items ?? [];
  return (
    <section aria-label={t`Waitlist`} className="min-w-0 space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <NativeSelect
          className="w-40"
          aria-label={t`Show`}
          value={status}
          onChange={(event) => {
            setStatus(event.target.value === "approved" ? "approved" : "waiting");
            setPage(0);
          }}
        >
          <NativeSelectOption value="waiting">{t`Waiting`}</NativeSelectOption>
          <NativeSelectOption value="approved">{t`Approved`}</NativeSelectOption>
        </NativeSelect>
        <form
          className="flex min-w-0 flex-1 basis-72 gap-2 sm:max-w-md"
          onSubmit={(event) => {
            event.preventDefault();
            if (address.trim()) void approve(address.trim());
          }}
        >
          <Input
            type="email"
            value={address}
            placeholder={t`Email`}
            aria-label={t`Email to approve`}
            onChange={(event) => setAddress(event.target.value)}
          />
          <Button type="submit" variant="outline" disabled={!address.trim()}>
            <Trans>Approve</Trans>
          </Button>
        </form>
      </div>
      {result ? (
        <p className="text-sm text-muted-foreground" aria-live="polite">
          {result}
        </p>
      ) : null}
      {failed ? (
        <RetryNotice onRetry={() => setReload((value) => value + 1)}>
          <Trans>Could not load</Trans>
        </RetryNotice>
      ) : null}
      {loading && !data ? <TabLoading /> : null}
      {data ? (
        <>
          <p className="text-sm text-muted-foreground" aria-live="polite">
            {data.total ? (
              <Trans>
                {page * PAGE_SIZE + 1}–{page * PAGE_SIZE + rows.length} of {data.total}
              </Trans>
            ) : status === "waiting" ? (
              <Trans>No one is waiting</Trans>
            ) : (
              <Trans>No one approved yet</Trans>
            )}
          </p>
          {rows.length ? (
            <div className="max-h-[65vh] max-w-full overflow-auto rounded-xl border border-border">
              <table
                className="w-full min-w-[520px] table-fixed text-left text-sm"
                aria-busy={loading}
              >
                <colgroup>
                  <col />
                  <col className="w-32" />
                  <col className="w-32" />
                </colgroup>
                <thead className="sticky top-0 z-20 bg-muted text-xs text-muted-foreground">
                  <tr>
                    <th className="px-3 py-2 font-medium">
                      <Trans>Email</Trans>
                    </th>
                    <th className="px-3 py-2 font-medium">
                      <Trans>Asked</Trans>
                    </th>
                    <th className="px-3 py-2 font-medium">
                      {status === "waiting" ? (
                        <span className="sr-only">
                          <Trans>Approve</Trans>
                        </span>
                      ) : (
                        <Trans>Approved</Trans>
                      )}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((entry) => (
                    <tr key={entry.email} className="border-t border-border align-middle">
                      <td className="truncate px-3 py-2 font-medium" title={entry.email}>
                        {entry.email}
                      </td>
                      <td className="px-3 py-2 text-muted-foreground">
                        {new Date(entry.requestedAt).toLocaleDateString()}
                      </td>
                      <td className="px-3 py-2">
                        {entry.approvedAt ? (
                          <span className="text-muted-foreground">
                            {new Date(entry.approvedAt).toLocaleDateString()}
                          </span>
                        ) : (
                          <Button
                            size="sm"
                            variant="outline"
                            aria-label={t`Approve ${entry.email}`}
                            onClick={() => approve(entry.email)}
                          >
                            <Trans>Approve</Trans>
                          </Button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
          {data.total > PAGE_SIZE ? (
            <div className="sticky bottom-0 z-10 flex min-h-12 items-center gap-2 border-t bg-background py-2">
              <ListPager
                page={page}
                pageCount={Math.ceil(data.total / PAGE_SIZE)}
                onPage={setPage}
                disabled={loading}
              />
            </div>
          ) : null}
        </>
      ) : null}
    </section>
  );
}
