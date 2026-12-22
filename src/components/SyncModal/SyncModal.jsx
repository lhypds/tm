import { useTranslation } from "react-i18next";
import { useState } from "react";
import { Modal, showToast } from "@ui";
import * as api from "@utils/api";
import styles from "./sync.module.css";

// The dialog of the dot after the sync server in the status bar: what taskmgrd does with that
// server, a row each, with a button that stops it for now and starts it again (see PUT
// /api/polling): pushing, and polling when POLLING=1. Stopped, this machine neither sends to the
// server nor takes from it, so a work's path can be changed here in peace. `polling` is the answer
// of api.getPolling, `lastPull` what its dot says about the last pull; `onChange` gets the new
// answer after a button.
export default function SyncModal({ isOpen, onClose, server, polling, lastPull, onChange }) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState("");
  if (!polling) return null;
  const paused = polling.paused || {};

  const toggle = async (what) => {
    setBusy(what);
    try {
      onChange(await api.setSyncPaused({ [what]: !paused[what] }));
    } catch (e) {
      showToast(e.message, undefined, undefined, "error");
    } finally {
      setBusy("");
    }
  };

  const row = (what, label, running) => (
    <div className={styles.row}>
      <span className={styles.name}>
        {label}
        <span className="machine-dot" data-state={paused[what] ? "paused" : "ok"} />
      </span>
      <span className={styles.state}>{paused[what] ? t("sync.stopped") : running}</span>
      <button type="button" className="btn" disabled={!!busy} onClick={() => toggle(what)}>
        {paused[what] ? t("sync.start") : t("sync.stop")}
      </button>
    </div>
  );

  return (
    <Modal isOpen={isOpen} onClose={onClose} title={t("sync.title")} className={styles.modal}>
      <div className={styles.body}>
        <div className={`mono ${styles.server}`}>{server}</div>
        {polling.pushing && row("pushing", t("sync.pushing"), t("sync.running"))}
        {polling.on && row("polling", t("sync.polling"), lastPull || t("sync.running"))}
        <p className={styles.note}>{t("sync.note")}</p>
      </div>
    </Modal>
  );
}
