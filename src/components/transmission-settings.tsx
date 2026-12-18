"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { runProbe } from "../lib/settings-service.ts";
import type {
  ConnectionPatch,
  ConnectionsInfo,
} from "../lib/connection-settings.ts";
import type { ConnectionStatus } from "../lib/connection-card.ts";
import { api, ErrorPanel, Icon } from "./shared.tsx";
import {
  ConnectionState,
  SettingsCheckButton,
  SettingsConfirmationDialog,
  SettingsSaveFeedback,
  SettingsServiceHeading,
  settingsFailureOf,
  type SettingsOperations,
} from "./settings-service.tsx";

type Draft = {
  url: string;
  username: string;
  password: string;
  downloadDir: string;
  label: string;
};

const SUGGESTED_DIR = "/data/Pron/PornoLab";

function draftOf(info?: ConnectionsInfo): Draft {
  const t = info?.transmission;
  return {
    url: t?.url ?? "",
    username: t?.username ?? "",
    password: "",
    downloadDir: t?.downloadDir ?? "",
    label: t?.label ?? "",
  };
}

/** Where a grabbed release is sent. Its own small card: the fields (user,
 * password, download folder) are not the URL-and-key shape of the others. */
export function TransmissionSettings({
  info,
  unavailable,
  saving,
  runOperation,
  onSave,
  onForbidden,
}: SettingsOperations & {
  info?: ConnectionsInfo;
  unavailable: boolean;
  onSave: (body: ConnectionPatch) => Promise<ConnectionsInfo>;
  onForbidden: () => void;
}) {
  const saved = info?.transmission ?? null;
  const [manual, setManual] = useState(false);
  const [draft, setDraft] = useState<Draft>(draftOf());
  const [status, setStatus] = useState<ConnectionStatus | null>(null);
  const [checking, setChecking] = useState(false);
  const [testResult, setTestResult] = useState<ConnectionStatus | null>(null);
  const [testError, setTestError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const removeRef = useRef<HTMLDialogElement>(null);
  const id = useId();
  const editing = manual || (info !== undefined && saved === null);
  const busy = saving || pending || checking;

  useEffect(() => {
    if (info && saved === null) setDraft(draftOf(info));
  }, [info, saved]);

  const verify = useCallback(
    async (queued: boolean) => {
      setChecking(true);
      try {
        const run = queued ? runOperation : runProbe;
        setStatus(
          await run(() => api<ConnectionStatus>("/api/admin/transmission")),
        );
      } catch (e) {
        const failure = settingsFailureOf(e);
        if (failure.forbidden) onForbidden();
        else
          setStatus({
            configured: true,
            error: { code: "x", message: failure.message },
          });
      } finally {
        setChecking(false);
      }
    },
    [runOperation, onForbidden],
  );
  useEffect(() => {
    void verify(false);
  }, [verify]);

  const change = (changes: Partial<Draft>) => {
    setDraft((d) => ({ ...d, ...changes }));
    setTestResult(null);
    setTestError(null);
    setError(null);
    setNotice(null);
  };

  const body = (): ConnectionPatch => ({
    transmissionUrl: draft.url.trim(),
    transmissionUsername: draft.username.trim(),
    ...(draft.password ? { transmissionPassword: draft.password } : {}),
    transmissionDownloadDir: draft.downloadDir.trim(),
    transmissionLabel: draft.label.trim(),
  });

  async function save(remove = false) {
    if (busy || !info || unavailable) return;
    setError(null);
    setNotice(null);
    if (!remove && !draft.url.trim()) {
      setError(
        saved
          ? "Enter a Transmission URL, or use Remove connection to remove it."
          : "Enter a Transmission URL and download folder, then save to check the connection.",
      );
      return;
    }
    if (!remove && !draft.downloadDir.trim()) {
      setError("A download folder is required.");
      return;
    }
    setPending(true);
    try {
      const data = await onSave(remove ? { transmissionUrl: "" } : body());
      setDraft(draftOf(data));
      setManual(false);
      setStatus(null);
      setNotice(
        remove
          ? "Transmission connection removed."
          : "Transmission settings saved.",
      );
      await verify(true);
    } catch (e) {
      const failure = settingsFailureOf(e);
      if (failure.forbidden) onForbidden();
      else setError(failure.message);
    } finally {
      setPending(false);
    }
  }

  async function test() {
    setChecking(true);
    setTestResult(null);
    setTestError(null);
    try {
      const b = body();
      setTestResult(
        await runProbe(() =>
          api<ConnectionStatus>("/api/admin/transmission/test", {
            method: "POST",
            body: JSON.stringify({
              url: b.transmissionUrl,
              username: b.transmissionUsername,
              ...(b.transmissionPassword
                ? { password: b.transmissionPassword }
                : {}),
              downloadDir: b.transmissionDownloadDir,
              label: b.transmissionLabel,
            }),
          }),
        ),
      );
    } catch (e) {
      const failure = settingsFailureOf(e);
      if (failure.forbidden) onForbidden();
      else setTestError(failure.message);
    } finally {
      setChecking(false);
    }
  }

  const failure = status?.error?.message;
  const state = checking
    ? "Checking…"
    : failure
      ? "Connection failed"
      : status?.configured
        ? "Connected"
        : !info
          ? "Loading configuration…"
          : saved
            ? "Not checked"
            : "Not configured";
  const testFailure = testError ?? testResult?.error?.message;
  const testLine = testFailure
    ? testFailure
    : testResult
      ? testResult.configured
        ? "Transmission " +
          (testResult.version ?? "") +
          " answered with these settings."
        : "Not configured — enter a URL to test."
      : null;

  return (
    <section className="panel p-5" aria-labelledby={id + "-heading"}>
      <SettingsServiceHeading
        id={id + "-heading"}
        title="Transmission"
        description="Downloads the releases people grab, straight into a library folder. Optional; without it Grab stays off."
        status={
          <>
            <ConnectionState state={state} />
            {!checking && !failure && status?.configured && status.version && (
              <span className="text-muted">
                Transmission · {status.version}
              </span>
            )}
          </>
        }
        action={
          !editing && (
            <div className="settings-service-buttons">
              <button
                type="button"
                className="btn"
                disabled={busy || !info || unavailable}
                onClick={() => {
                  setDraft(draftOf(info));
                  setNotice(null);
                  setManual(true);
                }}
              >
                <Icon name="edit" />
                Edit
              </button>
              {(failure || unavailable) && (
                <SettingsCheckButton
                  checking={checking}
                  disabled={busy}
                  onCheck={() => void verify(false)}
                />
              )}
            </div>
          )
        }
      />
      {saved && (
        <p className="mt-3 break-all text-sm text-muted">
          {saved.url} {"·"} downloads to <code>{saved.downloadDir}</code>
        </p>
      )}
      {failure && !checking && (
        <div className="mt-3">
          <ErrorPanel
            title="Transmission connection check failed"
            message={failure}
          />
        </div>
      )}
      {editing && info && (
        <form
          className="settings-service-editor"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <fieldset disabled={busy || unavailable}>
            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <label className="label" htmlFor={id + "-url"}>
                  Transmission URL
                </label>
                <input
                  id={id + "-url"}
                  className="input mt-2"
                  type="text"
                  autoComplete="off"
                  maxLength={2048}
                  placeholder="http://transmission:9091"
                  value={draft.url}
                  onChange={(e) => change({ url: e.target.value })}
                />
              </div>
              <div>
                <label className="label" htmlFor={id + "-dir"}>
                  Download folder
                </label>
                <input
                  id={id + "-dir"}
                  className="input mt-2"
                  type="text"
                  autoComplete="off"
                  maxLength={1024}
                  placeholder={SUGGESTED_DIR}
                  value={draft.downloadDir}
                  onChange={(e) => change({ downloadDir: e.target.value })}
                />
                <p className="mt-1 text-sm text-muted">
                  The path as Transmission sees it. It must be a folder your
                  library already scans.
                </p>
              </div>
              <div>
                <label className="label" htmlFor={id + "-user"}>
                  Username (optional)
                </label>
                <input
                  id={id + "-user"}
                  className="input mt-2"
                  type="text"
                  autoComplete="off"
                  maxLength={256}
                  value={draft.username}
                  onChange={(e) => change({ username: e.target.value })}
                />
              </div>
              <div>
                <label className="label" htmlFor={id + "-pass"}>
                  Password{saved?.passwordConfigured ? " (optional)" : ""}
                </label>
                <input
                  id={id + "-pass"}
                  className="input mt-2"
                  type="password"
                  autoComplete="off"
                  maxLength={256}
                  value={draft.password}
                  placeholder={
                    saved?.passwordConfigured
                      ? "Leave blank to keep the current password"
                      : "Enter password"
                  }
                  onChange={(e) => change({ password: e.target.value })}
                />
              </div>
              <div>
                <label className="label" htmlFor={id + "-label"}>
                  Label (optional)
                </label>
                <input
                  id={id + "-label"}
                  className="input mt-2"
                  type="text"
                  autoComplete="off"
                  maxLength={64}
                  value={draft.label}
                  onChange={(e) => change({ label: e.target.value })}
                />
              </div>
            </div>
            <div className="settings-check-row">
              <p className="text-sm text-muted">
                Check connection tests the values in this editor without saving.
                Leave the password blank to use the saved one. Moving to another
                server origin requires the password again.
              </p>
              <div className="settings-check">
                <SettingsCheckButton
                  checking={checking}
                  disabled={busy || unavailable}
                  helpId={testLine ? id + "-check" : undefined}
                  outcome={
                    testFailure
                      ? "failed"
                      : testResult?.configured
                        ? "connected"
                        : null
                  }
                  onCheck={() => void test()}
                />
                <p
                  id={id + "-check"}
                  className={
                    "settings-check-line" +
                    (testFailure
                      ? " is-failed"
                      : testResult?.configured
                        ? " is-connected"
                        : "")
                  }
                  role="status"
                >
                  {testLine}
                </p>
              </div>
            </div>
            <div className="settings-service-buttons settings-card-actions">
              <button
                type="submit"
                className="btn btn-accent"
                aria-busy={pending || undefined}
              >
                <Icon name="check" />
                {pending ? "Saving…" : "Save"}
              </button>
              {saved && (
                <button
                  type="button"
                  className="btn"
                  onClick={() => {
                    setManual(false);
                    setError(null);
                  }}
                >
                  <Icon name="close" />
                  Cancel
                </button>
              )}
            </div>
          </fieldset>
          <SettingsSaveFeedback
            notice={notice}
            error={error}
            errorTitle="Saving Transmission settings failed"
          />
        </form>
      )}
      {editing && saved && (
        <>
          <div className="settings-destructive-row">
            <button
              type="button"
              className="btn btn-danger"
              disabled={busy}
              onClick={() => removeRef.current?.showModal()}
            >
              <Icon name="trash" />
              Remove connection
            </button>
          </div>
          <SettingsConfirmationDialog
            dialogRef={removeRef}
            title="Remove the Transmission connection?"
            cancelLabel="Keep connection"
            confirmLabel="Remove connection"
            disabled={busy}
            onConfirm={() => void save(true)}
          >
            This removes the saved URL, credentials and download folder. Release
            requests already made stay in Velvarr, and Grab turns off until
            Transmission is set up again.
          </SettingsConfirmationDialog>
        </>
      )}
      {!editing && (
        <SettingsSaveFeedback
          notice={notice}
          error={error}
          errorTitle="Saving Transmission settings failed"
        />
      )}
    </section>
  );
}
