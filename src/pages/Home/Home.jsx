import { useTranslation } from "react-i18next";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import {
  SpaceTree,
  TaskList,
  TaskBoard,
  MonthPicker,
  TaskPanel,
  TaskEditorModal,
  ConfirmModal,
  SyncModal,
  HelpModal,
  FilePreviewModal,
  ConfigEditorModal,
  WorkEditModal,
  AddSpaceModal,
  RepositoryEditModal,
  SpacePreviewModal,
  IncomeAnalysisModal,
  Scheduler,
  MonthCalendar,
  LanguageSwitcher,
  UserMenu,
} from "@components";
import {
  PlusIcon,
  EnterIcon,
  XIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  RefreshIcon,
  PieIcon,
  ListIcon,
  BoardIcon,
  CalendarIcon,
  MonitorIcon,
  ScheduleIcon,
  TaskIcon,
} from "@components/icons";
import { BOARD_STATUSES, boardStatus } from "@components/TaskBoard";
import { showToast, hideToast, Checkbox } from "@ui";
import { useAuth } from "@store";
import * as api from "@utils/api";
import { ALL_MONTHS, inPeriod, taskMonths, monthLabel, previewKind, flattenTasks, filterTasks, formatDateTime } from "@utils/task";
import { groupWorksByOrigin, runName, runId, ambiguousRunNames } from "@utils/works";
import { copyText } from "@utils/clipboard";
import { findUrls } from "@utils/links";
import { useTaskFiles, lastPromptOf } from "@components/Attachments";
import { RunModal, MachinesModal, RunOnModal, useRuns, afterSteps, withStep, AFTER_SHOWN } from "@ai";
import { getMachines, analyzeLink, analyzeFile } from "@ai/api";
import { findHere, getHere, getHereUrl, useHere, isLocalPage } from "@utils/here";
import { useShortcuts, useWheelSteps, moveIndex, isTyping, modKey, withKey } from "@utils/keys";
import styles from "./home.module.css";

const EMPTY_DIR = {
  dir: "",
  absDir: "",
  isRoot: true,
  parent: null,
  crumbs: [],
  tasks: [],
  counts: { todo: 0, done: 0, pending: 0, aborted: 0 },
};

function readFlag(key, fallback) {
  try {
    const v = localStorage.getItem(key);
    return v == null ? fallback : v === "1";
  } catch {
    return fallback;
  }
}

// What Claude is told to do with its changes once a run's work is done, as the checkboxes under the
// prompt last left it: "branch" (a new branch), "push" (commit and push), "pr" (a pull request), some
// of them joined by commas (see AfterChecks), or null (nothing).
// The texts last searched for, newest first (see `remember` in Home), kept across sessions.
const MAX_SEARCH_HISTORY = 7;
function readSearchHistory() {
  try {
    const v = JSON.parse(localStorage.getItem("search.history"));
    return Array.isArray(v) ? v.filter((x) => typeof x === "string" && x).slice(0, MAX_SEARCH_HISTORY) : [];
  } catch {
    return [];
  }
}

function readRunAfter() {
  try {
    const v = localStorage.getItem("run.after");
    return afterSteps(v).join(",") || null;
  } catch {
    return null;
  }
}

// The list bar's filters, each space (every task, an origin, a work, a repository) with its own,
// kept by the space's path: { [path]: { month, showDone, showPending, showAbort } }. A space not
// filtered yet shows every task but the done and aborted ones. They are kept in taskmgr.json
// ("filters"), so they follow it to another browser or machine; localStorage only has a copy for
// the first paint, before the spaces are loaded.
const FILTER_DEFAULTS = { month: ALL_MONTHS, showDone: false, showPending: true, showAbort: false };

function readFilters() {
  try {
    const v = JSON.parse(localStorage.getItem("tasks.filters"));
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}

const isDefaultFilter = (f) => Object.keys(FILTER_DEFAULTS).every((k) => f[k] === FILTER_DEFAULTS[k]);

// The view in the middle: "list", "board" (the progress view) or "calendar" (a month of the
// calendars, see MonthCalendar), in the order v goes through them.
const VIEWS = ["list", "board", "calendar"];
function readView() {
  try {
    const view = localStorage.getItem("tasks.view");
    return VIEWS.includes(view) ? view : "list";
  } catch {
    return "list";
  }
}

// Whether the window is narrow (a phone, the width at which the page's layout folds, see
// home.module.css): the two side panels start closed then, whatever they were last time, as open
// they cover the tasks.
function isNarrow() {
  try {
    return window.matchMedia("(max-width: 860px)").matches;
  } catch {
    return false;
  }
}

function writeFlag(key, value) {
  try {
    localStorage.setItem(key, value ? "1" : "0");
  } catch {
    /* ignore */
  }
}

// A key for a task that is unique across spaces, for the selection.
const keyOf = (space, rel) => `${space.work}/${space.repository || ""}/${rel}`;

// The one page: the origins, works and repositories as a tree on the left, the tasks of the chosen
// one on the right. What is shown is in the path (/ for every task, /o/:origin for every task of an origin,
// /o/:origin/:work for a work's tasks and its repositories', and one more segment for a repository) and the folder
// inside a space in ?dir=, so back/forward and reload keep both. A work with ?dir= is a folder in
// the work's own tasks.
// The tooltip of the dot after the sync server in the status bar: how taskmgrd's last pull went
// (see api.getPolling); "" when the daemon does not poll, or nothing is known yet.
// The dot itself: amber while pushing or polling is stopped from its dialog, else how the last pull
// went when the daemon polls, and green when it only pushes.
function syncState(polling) {
  const paused = polling.paused || {};
  if ((polling.pushing && paused.pushing) || (polling.on && paused.polling)) return "paused";
  if (!polling.on) return "ok";
  return polling.ok && polling.fresh ? "ok" : "failed";
}

// Its tooltip: what is stopped, or else how the last pull went.
function syncTitle(polling, t) {
  if (!polling) return "";
  const paused = polling.paused || {};
  const pushing = polling.pushing && paused.pushing;
  const pull = polling.on && paused.polling;
  if (pushing && pull) return t("sync.bothPaused");
  if (pushing) return t("sync.pushingPaused");
  return pollingTitle(polling, t);
}

function pollingTitle(polling, t) {
  if (!polling?.on) return "";
  if (polling.paused?.polling) return t("sync.pollingPaused");
  if (!polling.at) return t("status.pollingNone");
  const when = formatDateTime(polling.at);
  if (!polling.ok) return t("status.pollingFailed", { when, error: polling.error || "" });
  return polling.fresh ? t("status.pollingOk", { when }) : t("status.pollingStale", { when });
}

const MAX_SPACE_HITS = 8; // works and repositories listed under the search box
const ALL_SCOPE = { all: "1" }; // the list of every work's tasks

export default function Home({ all = false }) {
  const { t } = useTranslation();
  const { logout } = useAuth();
  const { origin = "", work = "", repository = "" } = useParams();
  const space = useMemo(() => (work ? { origin, work, repository } : null), [origin, work, repository]);
  const spaceTo = all ? api.allPath : work ? api.spacePath(origin, work, repository) : api.originPath(origin);
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const dir = searchParams.get("dir") || "";
  // The tasks of several spaces in one list: every work, a whole origin, or a work at its top.
  const scope = useMemo(
    () => (all ? ALL_SCOPE : origin && !work ? { origin } : work && !repository && !dir ? { work } : null),
    [all, origin, work, repository, dir],
  );

  const [works, setWorks] = useState(null);
  const [origins, setOrigins] = useState([]); // the named origins, { origin, income, color }, some maybe without works
  const [worksError, setWorksError] = useState("");
  const [treeOpen, setTreeOpen] = useState(() => !isNarrow() && readFlag("panel.tree", true));
  const [detailOpen, setDetailOpen] = useState(() => !isNarrow() && readFlag("panel.detail", true));
  const [wantScheduler, setScheduler] = useState(() => readFlag("panel.scheduler", false)); // the right pane shows the scheduler, not the task (see `scheduler`)
  const [calendarOpen, setCalendarOpen] = useState(() => readFlag("panel.calendar", false)); // the scheduler shows the day's calendar under its page
  const schedulerKeys = useRef(null); // the scheduler's keys while the keyboard is on it (see Scheduler)
  const [calendarEnters, setCalendarEnters] = useState(0); // how many times the calendar view was asked for (see MonthCalendar's enterKey)
  const calendarKeys = useRef(null); // the calendar view's, while the keyboard is on the middle (see MonthCalendar)
  // The day the scheduler shows (it says so, see Scheduler), and a day asked of it: one clicked in
  // the calendar view ({ date }), let go once the scheduler has moved on to another.
  const [schedulerDay, setSchedulerDay] = useState(null);
  const [askedDay, setAskedDay] = useState(null);
  const [chosenEvent, setChosenEvent] = useState(null); // the event chosen in the calendars, by its id: one for the calendar view and the timetable
  // What the mouse is over in the right pane, shown hovered in the middle too: an event of the
  // timetable (its id: the same event in the calendar view) and a task of the scheduler's day
  // (its key: its row in the list, its card on the board).
  const [hoveredEvent, setHoveredEvent] = useState(null);
  const [hoveredTask, setHoveredTask] = useState(null);
  const hoverScheduled = useCallback((entry) => setHoveredTask(entry ? keyOf(entry, entry.rel) : null), []);
  // The task chosen in the scheduler (a click on its card, the keys), while the keyboard is on
  // it: its row in the list (its card on the board) is shaded too, as one hovered.
  // The list's own selection is let go then: one task is shaded in the list, not two.
  const [scheduledTask, setScheduledTask] = useState(null);
  const chooseScheduled = useCallback((entry) => {
    setScheduledTask(entry ? keyOf(entry, entry.rel) : null);
    if (entry) {
      setSelectedKey(null); // as unselectAll
      setGroupKeys([]);
    }
  }, []);
  const tellSchedulerDay = useCallback((date) => {
    setSchedulerDay(date);
    setAskedDay((asked) => (asked && asked.date !== date ? null : asked));
  }, []);
  const [pane, setPane] = useState("tasks"); // where j / k and friends go: "tree" or "tasks"
  // The list last loaded and the path it is for. On any other path `data` is empty and `loading`
  // until this path's own list arrives. That is decided while rendering, not in an effect after a
  // commit, so a click on a task's from tag never shows the previous list (with the tags gone)
  // first, not even for one frame. Re-reading the path shown (the periodic reload, the refresh
  // button) is not "loading": what is shown stays, even an empty list's "no tasks", until the
  // list that arrives differs (see `load`), so nothing flickers while nothing changed.
  const [loaded, setLoaded] = useState({ key: null, dir: EMPTY_DIR });
  const loadKey = JSON.stringify([scope, space, dir]);
  // A refresh asked for (the button, r) is "loading" too, so that it shows: see `refresh`.
  const [refreshing, setRefreshing] = useState(false);
  const loading = refreshing || loaded.key !== loadKey;
  const data = loading ? EMPTY_DIR : loaded.dir;
  const [loadError, setLoadError] = useState("");
  // How many lists arrived, changed or not: the selected task's attachments re-read themselves on
  // it (see useTaskFiles), since a file pushed from another machine changes no list.
  const [loads, setLoads] = useState(0);
  const [query, setQuery] = useState("");
  // A link alone in the box is pasted to make a task of it (enter, see analyzeToTask), not searched
  // for: the list and the works under the box are as with the box empty.
  const pastedLink = /^https?:\/\/\S+$/i.test(query.trim()) ? query.trim() : "";
  const searchQuery = pastedLink ? "" : query;
  // Text in the search box searches every work's tasks, not only the list of this path: that list
  // (`everything`, read when the search starts and re-read with each load) is then the one shown,
  // in place of the path's, which stays loaded and is back as soon as the box is emptied. Until
  // the first one arrives the search is over the path's own list.
  const searchAll = !all && searchQuery.trim() !== "";
  const searchAllRef = useRef(searchAll);
  searchAllRef.current = searchAll;
  const [everything, setEverything] = useState(null);
  const listData = searchAll && everything ? everything : data;
  const listScope = searchAll ? ALL_SCOPE : scope;
  // The new task modal is open: { space, dir, status, parent, files?, text? }, where the task goes (in a task
  // folder with `parent`, the task it is a subtask of) and the board column it belongs to, with the
  // files it starts with attached and the text it starts with (a pasted link or file read by Claude).
  const [creating, setCreating] = useState(null);
  // Files pasted into the search box (the box says their names): enter has Claude read the first
  // into a new task, which opens with them all attached (see analyzeToTask); typing or esc drops them.
  const [pasted, setPasted] = useState([]);
  const [analyzing, setAnalyzing] = useState(false);
  const searchRef = useRef(null);
  const [searchFocused, setSearchFocused] = useState(false);
  const [hitIndex, setHitIndex] = useState(-1); // the work / repository (or the past search) chosen under the search box, -1: none
  // The past searches, listed under the empty box once the down arrow asks for them: up / down
  // choose one and enter (or a click) searches for it again. A search is remembered when enter
  // leaves the box with it, for the tasks or for a work / repository.
  const [searchHistory, setSearchHistory] = useState(readSearchHistory);
  const [historyOpen, setHistoryOpen] = useState(false);
  const remember = (text) => {
    const q = text.trim();
    if (!q) return;
    const next = [q, ...searchHistory.filter((x) => x !== q)].slice(0, MAX_SEARCH_HISTORY);
    setSearchHistory(next);
    try {
      localStorage.setItem("search.history", JSON.stringify(next));
    } catch {
      /* ignore */
    }
  };
  const [focusing, setFocusing] = useState(null); // { key, area }: the task whose text ("task") or prompt ("prompt") the panel should focus
  const [promptOpen, setPromptOpen] = useState(() => readFlag("panel.prompt", false)); // the panel shows the task's prompt.txt under its text
  const [peekPromptOpen, setPeekPromptOpen] = useState(() => readFlag("preview.prompt", false)); // and the preview, on its own
  const [runAfter, setRunAfter] = useState(readRunAfter); // what Claude does with its changes once a run's work is done: "branch", "push", "pr", some of them joined by commas, or null (the checkboxes under the prompt)
  const [section, setSection] = useState("task"); // with the prompt shown, the text the keyboard is on in the panel: "task" or "prompt"
  const [saving, setSaving] = useState(false);
  const [confirm, setConfirm] = useState(null); // task to delete
  const [deleting, setDeleting] = useState(false);
  const [selectedKey, setSelectedKey] = useState(null); // the task the shortcuts act on
  // The tasks chosen together with it by ctrl / cmd and shift clicks (it among them), which the
  // checkbox, x / p / w and a drag on the board act on all at once; empty while it is alone.
  const [groupKeys, setGroupKeys] = useState([]);
  const anchorKey = useRef(null); // where a shift click's range starts: the task last clicked
  const [help, setHelp] = useState(false);
  const [command, setCommand] = useState(null); // text after ":" while in command mode
  const [preview, setPreview] = useState(null); // attachment shown in the preview modal
  const [previewEditing, setPreviewEditing] = useState(false); // the preview's text file being edited
  const closePreview = () => {
    setPreview(null);
    setPreviewEditing(false);
  };
  const [peek, setPeek] = useState(null); // task whose task.txt is shown, on space or a double click
  const [configOpen, setConfigOpen] = useState(false);
  const [editingWork, setEditingWork] = useState(null); // work whose name and income are being edited
  const [adding, setAdding] = useState(null); // what the add modal starts with: { type, origin, work }
  const [editingOrigin, setEditingOrigin] = useState(null); // { origin, description, income, color } of the origin being edited
  const [editingRepository, setEditingRepository] = useState(null); // { work, name, description, paths } of the repository being edited
  const [spacePeek, setSpacePeek] = useState(null); // the path of the tree's row whose preview is open (space on it)
  const [removing, setRemoving] = useState(null); // { origin } or { work, repository? } to remove from taskmgr.json
  const [showHidden, setShowHidden] = useState(() => readFlag("tree.showHidden", false)); // the tree shows hidden works too
  const [analysisOpen, setAnalysisOpen] = useState(false);
  const [view, setView] = useState(readView);
  // This space's filters: when the tasks were created (all, last / this week, or a month), and
  // whether the list shows done, pending and aborted tasks too (the board's aborted column too).
  const [filters, setFilters] = useState(readFilters);
  const { month, showDone, showPending, showAbort } = { ...FILTER_DEFAULTS, ...filters[spaceTo] };
  const setFilter = (patch) => {
    const next = { ...FILTER_DEFAULTS, ...filters[spaceTo], ...patch };
    setFilters((f) => ({ ...f, [spaceTo]: next }));
    filterSaving.current += 1;
    api
      .saveFilter(spaceTo, isDefaultFilter(next) ? null : next)
      .catch((e) => showToast(e.message))
      .finally(() => {
        filterSaving.current -= 1;
        filterSavedAt.current = Date.now();
      });
  };
  const setMonth = (v) => setFilter({ month: v });
  const setShowDone = (v) => setFilter({ showDone: v });
  const setShowPending = (v) => setFilter({ showPending: v });
  const setShowAbort = (v) => setFilter({ showAbort: v });

  // The panels' state is not kept from a narrow window, where they start closed anyway: what a
  // wide window had stays for the next wide one.
  useEffect(() => {
    if (!isNarrow()) writeFlag("panel.tree", treeOpen);
  }, [treeOpen]);
  useEffect(() => {
    if (!isNarrow()) writeFlag("panel.detail", detailOpen);
  }, [detailOpen]);
  useEffect(() => writeFlag("panel.scheduler", wantScheduler), [wantScheduler]);
  useEffect(() => writeFlag("panel.calendar", calendarOpen), [calendarOpen]);
  useEffect(() => writeFlag("panel.prompt", promptOpen), [promptOpen]);
  useEffect(() => writeFlag("preview.prompt", peekPromptOpen), [peekPromptOpen]);
  useEffect(() => {
    try {
      localStorage.setItem("run.after", runAfter || "");
    } catch {
      /* ignore */
    }
  }, [runAfter]);
  useEffect(() => writeFlag("tree.showHidden", showHidden), [showHidden]);
  useEffect(() => {
    try {
      localStorage.setItem("tasks.filters", JSON.stringify(filters));
    } catch {
      /* ignore */
    }
  }, [filters]);
  useEffect(() => {
    try {
      localStorage.setItem("tasks.view", view);
    } catch {
      /* ignore */
    }
  }, [view]);

  // The works in the tree: the hidden ones only when they are shown.
  const treeWorks = useMemo(() => (works && !showHidden ? works.filter((w) => !w.hidden) : works), [works, showHidden]);
  const hiddenCount = (works || []).filter((w) => w.hidden).length;

  const filtersMigrated = useRef(false);
  const filterSaving = useRef(0); // filter saves under way
  const filterSavedAt = useRef(0); // when the last one ended
  // The { works, origins, filters } every change to taskmgr.json answers with.
  const setSpaces = useCallback((d) => {
    setWorks(d.works);
    setOrigins(d.origins || []);
    // Not while a filter is being saved, nor just after: a reload that started before the save
    // would put the filter back as it was.
    if (d.filters && !filterSaving.current && Date.now() - filterSavedAt.current > 3000) {
      // The first time, filters only this browser has (from before they were kept in taskmgr.json)
      // are moved there.
      const local = !filtersMigrated.current && !Object.keys(d.filters).length ? readFilters() : {};
      filtersMigrated.current = true;
      const moving = Object.entries(local).filter(([, f]) => f && typeof f === "object" && !isDefaultFilter({ ...FILTER_DEFAULTS, ...f }));
      if (moving.length) {
        moving.reduce((p, [space, f]) => p.then(() => api.saveFilter(space, { ...FILTER_DEFAULTS, ...f })), Promise.resolve()).catch(() => {});
      } else {
        setFilters(d.filters);
      }
    }
    setWorksError("");
  }, []);

  const loadSpaces = useCallback(async () => {
    try {
      setSpaces(await api.listSpaces());
    } catch (e) {
      setWorksError(e.message);
    }
  }, [setSpaces]);

  // Only the latest load may set the list: an earlier one answering late (after the path changed)
  // would put another space's tasks on the right.
  const loadSeq = useRef(0);
  const loadEverything = useCallback(async () => {
    try {
      const d = await api.listAllTasks(ALL_SCOPE);
      setEverything((prev) => (JSON.stringify(prev) === JSON.stringify(d) ? prev : d));
    } catch {
      /* keep the last list: the search is then over it, or over the path's own */
    }
  }, []);
  useEffect(() => {
    if (searchAll) loadEverything();
  }, [searchAll, loadEverything]);
  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    if (searchAllRef.current) loadEverything(); // a change made to a task found shows there too
    try {
      const d = scope ? await api.listAllTasks(scope) : await api.listTasks(space, dir);
      if (seq !== loadSeq.current) return;
      // The same list again (most periodic reloads) keeps the state it has: nothing re-renders,
      // and nothing that follows `data` (the selected task's attachments) re-reads itself.
      setLoaded((prev) => (prev.key === loadKey && JSON.stringify(prev.dir) === JSON.stringify(d) ? prev : { key: loadKey, dir: d }));
      setLoads((n) => n + 1);
      setLoadError("");
    } catch (e) {
      if (seq !== loadSeq.current) return;
      setLoaded({ key: loadKey, dir: EMPTY_DIR });
      setLoadError(e.message);
    }
  }, [scope, space, dir, loadKey, loadEverything]);

  // Whether taskmgrd polls the sync server and how its last pull went (see api.getPolling), for the
  // dot after the server's host in the status bar; null until the first answer. A failed read keeps
  // what is shown.
  const [polling, setPolling] = useState(null);
  const [syncOpen, setSyncOpen] = useState(false); // the dialog of that dot (see SyncModal)
  const loadPolling = useCallback(async () => {
    try {
      setPolling(await api.getPolling());
    } catch {
      /* keep the last state */
    }
  }, []);

  // Re-read the works as well: a task folder may have been created or removed. And the polling
  // state, which the periodic reload and the refresh button keep current this way.
  const reload = useCallback(() => Promise.all([load(), loadSpaces(), loadPolling()]), [load, loadSpaces, loadPolling]);

  // The refresh button and r: the list is emptied and says "Loading..." while the page is read
  // again, for a moment at least, so a quick read still shows it. So do the tree on the left and
  // the pane on the right (the task panel or the scheduler), which are read again with it.
  const refresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await Promise.all([reload(), new Promise((done) => setTimeout(done, 300))]);
    } finally {
      setRefreshing(false);
    }
  }, [reload]);

  useEffect(() => {
    loadSpaces();
    loadPolling();
  }, [loadSpaces, loadPolling]);

  // The host of the server this machine syncs with (SYNC_SERVER in .env), for the status bar's right
  // end; "" when there is none. Read once: it changes only with a restart.
  const [syncServer, setSyncServer] = useState("");
  const [syncServerUrl, setSyncServerUrl] = useState(""); // its web UI, which the host in the status bar opens
  useEffect(() => {
    api.getSettings().then(
      (s) => {
        setSyncServer(s.syncServer || "");
        setSyncServerUrl(s.syncServerUrl || "");
      },
      () => {},
    );
  }, []);

  // Which of the server's machines this browser is on, looked for once the page is open (see
  // @utils/here): a folder synced by it is then opened on it, in front of the user.
  useEffect(() => {
    getMachines().then((d) => findHere(d.machines), () => {});
  }, []);

  // The page re-reads itself every ten seconds while the tab is visible: the tasks, for changes
  // pushed from another machine or made with the cli, and the works, which keeps the dot beside a
  // machine id (see MachineDot) current, since it goes grey three minutes after that machine's last
  // push or poll.
  useEffect(() => {
    const id = setInterval(() => {
      if (document.visibilityState === "visible") reload();
    }, 10 * 1000);
    return () => clearInterval(id);
  }, [reload]);

  // The root (every origin's tasks) is just "taskmgr".
  useEffect(() => {
    document.title = work ? `taskmgr - ${work}${repository ? ` / ${repository}` : ""}` : origin ? `taskmgr - ${origin}` : "taskmgr";
  }, [origin, work, repository]);

  // Replace old /w links with the canonical origin path once the config is available.
  useEffect(() => {
    if (!work || origin || !works) return;
    const canonicalOrigin = works.find((item) => item.work === work)?.origin;
    if (canonicalOrigin)
      navigate(
        { pathname: api.spacePath(canonicalOrigin, work, repository), search: searchParams.toString() },
        { replace: true },
      );
  }, [origin, work, repository, works, navigate, searchParams]);

  // A new path (`load` is remade for it) loads its list; until it arrives the page is empty and
  // "loading" (see `data`). The periodic reload and the retry button call `load` directly, and the
  // list stays while they run.
  useEffect(() => {
    setQuery("");
    load();
  }, [load]);

  // The tree's rows in order (all origins, each origin, then its works and their repositories),
  // including the spaces whose folder is missing. `group`, `item` and `repository` are what the
  // row is of (an origin's group, a work, a repository of it), for the row's keys (see treeKey).
  const spaces = useMemo(
    () => [
      { to: api.allPath, exists: true },
      ...groupWorksByOrigin(treeWorks, origins).flatMap((g) => [
        ...(g.origin ? [{ to: api.originPath(g.origin), exists: true, group: g }] : []),
        ...g.works.flatMap((w) => [
          { to: api.spacePath(g.origin, w.work), root: w.root, exists: w.exists, item: w },
          ...w.repositories.map((p) => ({ to: api.spacePath(g.origin, w.work, p.name), root: p.root, exists: p.exists, item: w, repository: p })),
        ]),
      ]),
    ],
    [treeWorks, origins],
  );
  // The row previewed (see SpacePreviewModal), as it is now: null once it is gone from the tree.
  const spacePeekEntry = (spacePeek && spaces.find((s) => s.to === spacePeek && (s.group || s.item))) || null;
  // The edit dialog of a row: an origin's, a work's or a repository's.
  const editSpace = ({ group: g, item: w, repository: p }) => {
    if (p) setEditingRepository({ work: w.work, name: p.name, description: p.description, paths: p.paths });
    else if (w) setEditingWork(w);
    else if (g) setEditingOrigin({ origin: g.origin, description: g.description, income: g.income, color: g.color });
  };
  // The space on the right when its task folder does not exist. A list of several spaces just
  // leaves the missing ones out.
  const missing = (!listScope && spaces.find((s) => s.to === spaceTo && !s.exists)) || null;

  const selectSpace = (to, replace = false) => {
    if (to !== spaceTo || dir) navigate(to, { replace });
  };

  // Every task with the space it lives in, a key unique across spaces, and, in a list of several
  // spaces, where it is from: its repository, or its work for a work's own task in an origin's or
  // in all of them. The whole work / repository path is kept for the hover title and search. The
  // tasks are a tree (each with its subtasks, which live in the same space); `tree` keeps that
  // shape, `tasks` is every task as a row under its parent, in the list's order.
  const tree = useMemo(() => {
    // A task of one space has no space of its own to show on an origin's page (which can only
    // happen with a list that is not this path's), so it is left out.
    const list = listData.tasks.flatMap((t) => {
      const s =
        t.work !== undefined
          ? { origin: (works || []).find((item) => item.work === t.work)?.origin || "", work: t.work, repository: t.repository }
          : space;
      if (!s) return [];
      // On a work's page (which has the origin in its path too) a task is from its repository only.
      const path = !listScope ? [] : listScope.work ? [s.repository].filter(Boolean) : [s.work, s.repository].filter(Boolean);
      const from = path.join(" / ");
      const fromParts = path.slice(-1);
      const fromColor = origins.find((o) => o.origin === s.origin)?.color || "";
      const decorate = (task) => ({
        ...task,
        space: s,
        key: keyOf(s, task.rel),
        from,
        fromPath: path.map((p) => `/${p}`).join("").toLowerCase(), // what a search with a slash ("/work", "/repository") is matched against
        fromParts,
        fromColor,
        subtaskCount: (task.subtasks || []).length, // all of them, whatever a filter keeps (the board's subtasks button)
        subtasks: (task.subtasks || []).map(decorate),
      });
      return decorate(t);
    });
    // In the list of every origin's tasks, those of one origin are together: the origins in the
    // tree's order (the tasks of works without one last), each one's tasks in the list's order.
    if (!listScope?.all) return list;
    const rank = (t) => {
      const i = origins.findIndex((o) => o.origin === t.space.origin);
      return i < 0 ? origins.length : i;
    };
    return [...list].sort((a, b) => rank(a) - rank(b));
  }, [listData.tasks, space, listScope, works, origins]);
  const tasks = useMemo(() => flattenTasks(tree), [tree]);

  // The time filter's entries (all, last / this week, then the months, this one first); a month
  // that this list has no task from shows every task.
  const months = useMemo(() => taskMonths(tasks), [tasks]);
  const monthIndex = Math.max(
    0,
    months.findIndex((m) => m.key === month),
  );
  const monthKey = months[monthIndex].key;

  // The board's columns: todo, done and pending always, aborted only while aborted tasks are shown.
  const boardStatuses = useMemo(() => BOARD_STATUSES.filter((s) => s !== "aborted" || showAbort), [showAbort]);

  const visible = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const keep = (t) =>
      inPeriod(t, monthKey) &&
      (!q || t.title.toLowerCase().includes(q) || t.id.includes(q) || t.from.toLowerCase().includes(q) || t.fromPath.includes(q));
    const drop = (t) => (!showAbort && t.status === "aborted") || (view !== "board" && !showPending && t.status === "pending");
    // a done task hidden stays while a subtask under it is still shown (one not done): it is not
    // over yet, and the subtask needs it above
    const dropAlone = (t) => view !== "board" && !showDone && t.status === "done";
    // A task stays when a subtask of it is kept, so the search and the time never hide a task that
    // matches them. The list shows every task under its parent, and leaves the pending and the
    // aborted tasks out, their subtasks with them, unless they are shown; a done task is left out
    // only when no subtask of it is shown. The board always has its todo / done / pending columns, and
    // its aborted column while aborted tasks are shown; only the tasks at the top are its cards,
    // each in the column of its status (its subtasks are a board of their own, see enterTask), and
    // on it j / k go down a column and on into the next one.
    const kept = filterTasks(tree, keep, drop, dropAlone);
    if (view !== "board") return flattenTasks(kept);
    return boardStatuses.flatMap((s) => kept.filter((t) => boardStatus(t) === s));
  }, [tree, searchQuery, view, showDone, showPending, showAbort, boardStatuses, monthKey]);

  // No row is selected until one is chosen, or when the selected task is not in this list (a new
  // folder, a filter, a deleted task); j (or a wheel notch down) then starts from the first row.
  const selectedIndex = visible.findIndex((t) => t.key === selectedKey);
  const selected = visible[selectedIndex] || null;
  // The right pane shows the scheduler: asked for (its icon, t) while a task is selected; with
  // none, it is what the pane shows until the task panel is asked for (`emptyTask`: its icon
  // or t again, for "No task selected"), which lasts until a task is selected. Not in the progress
  // view: there the pane says "No task selected" with none, and shows the scheduler only when asked.
  const [emptyTask, setEmptyTask] = useState(false);
  const schedulerAsked = !!selected || view === "board"; // the pane goes by `wantScheduler`
  const scheduler = schedulerAsked ? wantScheduler : !emptyTask;
  const hasSelected = !!selected;
  useEffect(() => {
    if (hasSelected) setEmptyTask(false);
  }, [hasSelected]);

  // The works and repositories the search box's text names, listed under the box: those of the
  // tree (so a hidden work only while those are shown), a work by its name, a repository by its
  // own, each with the path it is under. Up / down choose one and enter (or a click) goes to it.
  // Text with a slash is a path: what follows the last slash names a work or a repository and
  // what is before it the path that one is under (a work's origin, a repository's "origin/work"),
  // so "/api" is every work and repository named so and "tm/api" those under a "tm".
  const spaceHits = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return [];
    const cut = q.lastIndexOf("/");
    const under = cut < 0 ? null : q.slice(0, cut).replace(/^\/+/, ""); // null: no slash typed
    const last = q.slice(cut + 1);
    const hits = [];
    for (const w of treeWorks || []) {
      const origin = w.origin || "";
      const workPath = [origin, w.work].filter(Boolean).join("/").toLowerCase();
      if (under === null ? w.work.toLowerCase().includes(q) : w.work.toLowerCase().includes(last) && origin.toLowerCase().includes(under))
        hits.push({ to: api.spacePath(origin, w.work), name: w.work, under: [origin].filter(Boolean) });
      for (const r of w.repositories || []) {
        if (r.name.toLowerCase().includes(last) && (!under || workPath.includes(under)))
          hits.push({ to: api.spacePath(origin, w.work, r.name), name: r.name, under: [origin, w.work].filter(Boolean) });
      }
    }
    return hits.slice(0, MAX_SPACE_HITS);
  }, [searchQuery, treeWorks]);
  const hitsOpen = searchFocused && spaceHits.length > 0;
  const historyShown = searchFocused && historyOpen && !query && searchHistory.length > 0;
  const searchAgain = (text) => {
    setQuery(text);
    setHistoryOpen(false);
    setHitIndex(text.includes("/") ? 0 : -1);
  };

  // Out of the search box and onto the tasks (the board's column of the selected task): enter
  // there, with nothing chosen under it. A selection the search left out moves to the first task.
  function focusTasks() {
    remember(query);
    searchRef.current?.blur();
    const task = selected || visible[0] || null;
    if (task && !selected) setSelectedKey(task.key);
    setPane(view === "board" ? (task ? boardStatus(task) : boardPaneOf(pane)) : "tasks");
  }
  const boardPaneOf = (p) => (boardStatuses.includes(p) ? p : boardStatuses[0]);

  // A pasted link (the box holding a URL alone) or pasted files, at enter: Claude Code reads it on the
  // server (ai/analyze.js) and the new task dialog opens with the text it made (title, short
  // description, a blank line, the body; a Slack message's URLs), the files attached, in the space
  // Claude picked by the works' and repositories' descriptions (the folder on the right when it
  // picked that one; the dialog can move it).
  async function analyzeToTask() {
    if (analyzing) return;
    const files = pasted;
    const open = canAdd ? space : null;
    if (!open && !addSpaces.length) return showToast(t("toast.nowhereToAdd"));
    setAnalyzing(true);
    showToast(t("toast.analyzing"), null);
    try {
      const { text, space: to } = files.length ? await analyzeFile(files[0], open) : await analyzeLink(pastedLink, open);
      const same = (a, b) => !!a && !!b && a.work === b.work && (a.repository || "") === (b.repository || "");
      const picked = to && addSpaces.find((sp) => same(sp, to));
      const target = picked && !same(picked, open) ? { space: picked, dir: "" } : open ? { space: open, dir } : { space: picked || addSpaces[0], dir: "" };
      hideToast();
      setQuery("");
      setPasted([]);
      searchRef.current?.blur();
      setCreating({ ...target, status: "todo", parent: null, files, text });
    } catch (e) {
      showToast(t("toast.analyzeFailed", { error: e.name === "TimeoutError" ? t("toast.analyzeTimeout") : e.message }), 6000);
    } finally {
      setAnalyzing(false);
    }
  }

  // Enter in the search box, or its enter button: a pasted link or files made into a task, the past
  // search or the work / repository chosen under it, else onto the tasks.
  function searchEnter() {
    if (pasted.length || pastedLink) analyzeToTask();
    else if (historyShown && searchHistory[hitIndex]) searchAgain(searchHistory[hitIndex]);
    else if (hitsOpen && spaceHits[hitIndex]) openHit(spaceHits[hitIndex]);
    else focusTasks();
  }

  function openHit(hit) {
    remember(query);
    setQuery("");
    setHitIndex(-1);
    searchRef.current?.blur();
    setPane(view === "board" ? boardPaneOf(pane) : "tasks");
    selectSpace(hit.to);
  }

  // The tasks chosen, in the order shown: the group, or the selected task alone. Selecting a task
  // outside the group (the keys, a new folder) ends it.
  const chosen = useMemo(
    () => (groupKeys.length ? visible.filter((t) => groupKeys.includes(t.key)) : selected ? [selected] : []),
    [groupKeys, visible, selected],
  );
  const chosenKeys = useMemo(() => new Set(chosen.map((t) => t.key)), [chosen]);
  useEffect(() => {
    if (groupKeys.length && !groupKeys.includes(selectedKey)) setGroupKeys([]);
  }, [groupKeys, selectedKey]);

  // A click on a task (`e`, the click), or its taking the focus (no `e`: a tab, a press, a drag
  // picking a card up). A plain click selects it alone; ctrl / cmd adds it to the chosen tasks or
  // takes it out; shift chooses every task from the one last clicked to it (with ctrl / cmd, on
  // top of those chosen). The focus selects a task only when it is not chosen already, so pressing
  // on one of several chosen (to drag them) keeps them.
  function selectTask(task, e) {
    if (!e) {
      // the scheduler shown for want of a selected task stays as this one is picked up (to be
      // dragged onto it); a click, which comes after, shows the task
      if (!selected && scheduler) setScheduler(true);
      if (!chosenKeys.has(task.key)) selectTask(task, {});
      return;
    }
    const adding = e.ctrlKey || e.metaKey;
    // a plain click shows the task: the panel is back in place of the scheduler (a press that
    // drags a task onto the scheduler is no click)
    if (e.type === "click" && !adding && !e.shiftKey) setScheduler(false);
    const keys = chosen.map((t) => t.key);
    const from = visible.findIndex((t) => t.key === (keys.includes(anchorKey.current) ? anchorKey.current : selectedKey));
    const to = visible.findIndex((t) => t.key === task.key);
    if (e.shiftKey && from >= 0 && to >= 0) {
      const range = visible.slice(Math.min(from, to), Math.max(from, to) + 1).map((t) => t.key);
      setGroupKeys(adding ? [...new Set([...keys, ...range])] : range);
      setSelectedKey(task.key);
      return;
    }
    anchorKey.current = task.key;
    if (!adding) {
      setGroupKeys([]);
      setSelectedKey(task.key);
    } else if (!keys.includes(task.key)) {
      setGroupKeys([...keys, task.key]);
      setSelectedKey(task.key);
    } else {
      const rest = keys.filter((k) => k !== task.key);
      setGroupKeys(rest.length > 1 ? rest : []);
      setSelectedKey(task.key === selectedKey ? (rest.at(-1) ?? null) : selectedKey);
    }
  }

  function unselectAll() {
    setSelectedKey(null);
    setGroupKeys([]);
  }

  // The runs of Claude Code on tasks (started by the run button beside a prompt), followed live by
  // useRuns.
  // The run button opens the run's dialog (`runKey`: the task whose run it shows), starting a run
  // when the task has none; the dialog shows the run as it is now, so a new run on the same task
  // shows there too. A question Claude asks, on whatever task, shows as a toast.
  // A run over leaves its record in the task folder (see ai/record.js): the selected task's files
  // are re-read, so the list of runs under the prompt shows it at once.
  const ai = useRuns({
    onAsk: (run) => showToast(t("ai.asks", { title: run.task.title }), 6000),
    onEnd: () => setLoads((n) => n + 1),
  });
  const selectedRun = ai.runFor(selected);
  // Where the selected task would run: here, or, for a copy pushed from another machine, on that
  // machine (see server/ai/ai.js), which needs its taskmgrd connected as a runner (AI_RUNNER=1 there).
  // The reason it cannot now, for the run button; null when it can, or nothing is known yet. A
  // folder two machines sync can run while either's runner is connected: which one is asked once
  // the button is pressed (see openRun).
  // The tree's entry of a task's space (a work, or a repository of one), which says where it runs.
  const runSpaceOf = (sp) => {
    const w = sp && works?.find((x) => x.work === sp.work);
    return (w && (sp.repository ? w.repositories.find((p) => p.name === sp.repository) : w)) || null;
  };
  const runMachinesOf = (sp) => {
    const entry = runSpaceOf(sp);
    return entry?.remote ? entry.machines || [] : [];
  };
  const noRunnerOf = (sp) => {
    const entry = runSpaceOf(sp);
    return !entry?.remote ? null : !entry.machine ? t("ai.noMachine") : entry.machine.runner ? null : t("ai.noRunner", { machine: entry.machine.name });
  };
  const noRunner = noRunnerOf(selected?.space);
  // The selected task's attachments; on the Task panel j / k walk them and space opens one. Also the
  // records of its runs of Claude Code (attachments.runs), which the run button shows when the task
  // has no run going.
  const attachments = useTaskFiles(selected?.space, selected?.rel, loads);
  const [runKey, setRunKey] = useState(null);
  const [runFolder, setRunFolder] = useState(null); // a record picked from the list under the prompt, shown whatever run is going
  const [runFile, setRunFile] = useState(null); // the task.txt or prompt.txt previewed from the run dialog
  const [runSeed, setRunSeed] = useState(null); // the task the dialog was opened for, shown until the list has it (one just created)
  const runTask = runKey ? tasks.find((task) => task.key === runKey) || (runSeed?.key === runKey ? runSeed : null) : null;
  // The records are the selected task's: the dialog shows them for that task only.
  const savedRuns = runTask && runTask.key === selected?.key ? attachments.runs : [];
  const [starting, setStarting] = useState(false); // a run asked for and not answered yet: the dialog says so, rather than showing the task's last run
  // The Files dropped under a task's prompt, by the task's key, until its next run starts: they are
  // given with that run (written into its record folder, .claude_<time>, for Claude to read).
  // putPromptFiles(key, list) sets a task's (none: forgotten); the ref has them as they are now, for
  // a run started right after they were set.
  const [promptFiles, setPromptFiles] = useState({});
  const promptFilesRef = useRef({});
  const putPromptFiles = (key, list) => {
    const next = { ...promptFilesRef.current };
    if (list?.length) next[key] = list;
    else delete next[key];
    promptFilesRef.current = next;
    setPromptFiles(next);
  };
  const isGoing = (run) => !!run && (run.status === "running" || run.status === "queued");
  const showRun = (task, folder) => {
    setRunKey(task.key);
    setRunSeed(task);
    setRunFolder(folder);
    setRunFile(null);
  };
  // A run starts, with what to do after the work as the checkboxes under the prompt say (`after`:
  // a new task's own, see saveEditor), on `machine` when the task's folder is synced by two;
  // refused (the machine not connected, say), the dialog closes again. The files dropped under the
  // task's prompt go with the run, and are let go once it has started.
  const startRun = async (task, machine = null, after = runAfter) => {
    showRun(task, null);
    setStarting(true);
    const files = promptFilesRef.current[task.key] || [];
    const ok = await ai.start(task, after, machine, files);
    setStarting(false);
    if (!ok) return closeRun();
    if (promptFilesRef.current[task.key] === files) putPromptFiles(task.key, null);
    setLoads((n) => n + 1); // its prompt.txt was emptied as the run began
  };
  // Pressed on a task whose folder two machines sync, the run button opens the run's dialog and, in
  // front of it, asks which one runs the task (`pickRun`: the task, the machines, and the one of them
  // the keyboard is on; see RunOnModal): enter or a click runs it there, esc lets go, closing the
  // run's dialog with it. Only a machine whose runner is connected can be picked: the keys, the
  // wheel and the pointer pass the others over (index -1 while none can). Whether a runner is
  // connected is asked again while the list is open, as the tree's answer may be minutes old.
  const [pickRun, setPickRun] = useState(null); // { task, machines, index, after } while the machines are listed
  const firstReady = (machines) => machines.findIndex((m) => m.runner);
  // The next machine that can be picked from `index` on, `dir` 1 down or -1 up; `index` when none.
  const stepReady = (machines, index, dir) => {
    for (let i = index + dir; i >= 0 && i < machines.length; i += dir) if (machines[i].runner) return i;
    return index;
  };
  const picking = !!pickRun;
  useEffect(() => {
    if (!picking) return undefined;
    let stale = false;
    const load = () =>
      getMachines().then(
        (d) => {
          if (stale) return;
          setPickRun((p) => {
            if (!p) return p;
            const machines = p.machines.map((m) => ({ ...m, ...(d.machines || []).find((x) => x.name === m.name) }));
            return { ...p, machines, index: machines[p.index]?.runner ? p.index : firstReady(machines) };
          });
        },
        () => {}, // not answered: the list stays as it is
      );
    load();
    const id = setInterval(load, 3000);
    return () => {
      stale = true;
      clearInterval(id);
    };
  }, [picking]);
  const openRun = async (task, folder = null, after = runAfter) => {
    if (folder) {
      showRun(task, folder);
      selectRun(folder); // the keyboard is on the record opened, so space closes and opens it again
      return;
    }
    if (isGoing(ai.runFor(task))) return showRun(task, null); // the run going opens
    const machines = runMachinesOf(task.space);
    if (machines.length > 1) {
      showRun(task, null);
      setPickRun({ task, machines, index: firstReady(machines), after });
      return;
    }
    await startRun(task, null, after);
  };
  const movePick = (dir) => setPickRun((p) => p && { ...p, index: p.index < 0 ? firstReady(p.machines) : stepReady(p.machines, p.index, dir) });
  const confirmPick = (index) => {
    const m = pickRun?.machines[index];
    if (!m?.runner) return; // not one that can be picked
    const { task, after } = pickRun;
    setPickRun(null);
    startRun(task, m.name, after);
  };
  const cancelPick = () => {
    setPickRun(null);
    closeRun();
  };
  const closeRun = () => {
    setRunKey(null);
    setRunSeed(null);
    setRunFolder(null);
    setRunFile(null);
    setLoads((n) => n + 1); // whatever the run left in the task folder (its record, its files) shows now
  };
  // The Machine runs dialog, opened from the header: every run of Claude Code the server has, under
  // the machine it is on, and a prompt to run on the machines that sync with this server, on no task
  // (see MachinesModal). The run the new task dialog's Execute starts shows in a run dialog of its
  // own (`machineRunId`), under a stand-in for the task it has not.
  const [machinesOpen, setMachinesOpen] = useState(false);
  const here = useHere(); // the machine this browser is on, "" until found: named at the right end of the status bar
  const [machineRunId, setMachineRunId] = useState(null);
  const [machineRunFile, setMachineRunFile] = useState(null); // its prompt, previewed from that dialog
  const machineRun = machineRunId ? ai.runs[machineRunId] || null : null;
  const machineRunTask = useMemo(
    () => (machineRun ? { key: machineRun.task.key, title: machineRun.task.title, rel: "", space: null } : null),
    [machineRun?.task.key, machineRun?.task.title], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const machinesBusy = ai.going.length > 0; // a run is going, whatever it is on: a dot on the header's button meanwhile
  const closeMachineRun = () => {
    setMachineRunId(null);
    setMachineRunFile(null);
  };
  const [fileRel, setFileRel] = useState(null);
  // the panel's file list as shown, folders and what is in the open ones included (see fileRows)
  const fileList = attachments.rows;
  const fileIndex = fileList.findIndex((f) => f.rel === fileRel);
  const selectedFile = fileList[fileIndex] || null;
  // The run record the keyboard is on, among those listed under the prompt (j / k walk them after
  // the prompt; space opens one in the run dialog, d removes it). One thing is chosen at a time: a
  // file, a record, or a text (see selectSection).
  const [pickedRun, setPickedRun] = useState(null);
  const pickedRecord = attachments.runs.find((r) => r.folder === pickedRun) || null;
  // The checkbox under the prompt the keyboard is on (its index in AFTER_SHOWN), j / k walk them
  // between the prompt and its runs; space / enter tick it or untick it.
  const [pickedCheck, setPickedCheck] = useState(null);
  const promptSubmit = useRef(null); // the panel's prompt's submit (see TaskPanel): cmd+enter on its part runs it
  const checkAt = promptOpen ? pickedCheck : null;
  const selectFile = (rel) => {
    setFileRel(rel);
    setPickedRun(null);
    setPickedCheck(null);
  };
  const selectRun = (folder) => {
    setPickedRun(folder);
    setFileRel(null);
    setPickedCheck(null);
  };
  const selectCheck = (i) => {
    setPickedCheck(i);
    setFileRel(null);
    setPickedRun(null);
  };
  // Remove a run's record (d on it, or its ×): the delete popup asks first, as for a file (d again
  // confirms; see confirmDeleteFile), then the highlight moves to the next record, else the previous,
  // else off.
  const forgetRecord = (record) => setRemovingFile({ hook: attachments, record });
  // The same for the task preview opened with space: j / k pick a file, enter opens it.
  // peek holds the key; the task itself is read fresh, so a saved edit shows at once
  const peekTask = tasks.find((task) => task.key === peek?.key) || peek;
  const editorKeys = useRef(null); // the task dialog's keys while it is open (see TaskEditorModal)
  const peekAttachments = useTaskFiles(peekTask?.space, peekTask?.rel, loads);
  const peekFiles = peekAttachments.files.filter((f) => !f.isDir);
  const [peekFileRel, setPeekFileRel] = useState(null);
  const peekFile = peekFiles.find((f) => f.rel === peekFileRel) || null;
  // A task on a scheduler day, clicked: its preview, as a double click on it in the list opens.
  // The task is read where it is now (it may be of a space that is not listed).
  async function openScheduled(entry) {
    const s = { origin: (works || []).find((w) => w.work === entry.work)?.origin || "", work: entry.work, repository: entry.repository };
    try {
      const { task } = await api.getTask(s, entry.rel);
      setPeek({ ...task, space: s, key: keyOf(s, task.rel) });
    } catch (e) {
      showToast(e.message, 4000);
      setLoads((n) => n + 1); // the day is read again: the task has moved, or is gone
    }
  }
  // A task on a scheduler day marked (its box, or x / p / w on it): done, pending or aborted, or
  // back to todo when it is that already, as in the list.
  async function markScheduled(entry, status) {
    const s = { origin: (works || []).find((w) => w.work === entry.work)?.origin || "", work: entry.work, repository: entry.repository };
    try {
      await api.setStatus(s, entry.rel, entry.status === status ? "todo" : status);
    } catch (e) {
      showToast(e.message, 4000);
    }
    try {
      await reload(); // the list, and with it the day (the task's folder is renamed with its status)
    } catch (e) {
      showToast(e.message);
    }
  }
  // The right pane shows the scheduler (s) or the task (t). It is opened when it was folded,
  // unless `open` is false (t: what is in the pane changes, a folded pane stays folded).
  // The scheduler opened (s, its icon) lets the list's selection go: the task shaded in the list
  // is from then on the one chosen in the scheduler.
  function showScheduler(on, open = true) {
    if (on && open) {
      unselectAll();
      setScheduler(true);
      setEmptyTask(false); // with no task selected the pane goes by this
    } else if (schedulerAsked) setScheduler(on);
    else setEmptyTask(!on);
    if (open) setDetailOpen(true);
  }
  // The scheduler takes the right pane, and gives it back to the task the next time. (The header
  // has a button for each, see showScheduler.)
  function toggleScheduler() {
    showScheduler(!(scheduler && detailOpen));
  }
  // The calendar in the scheduler's bar, and d on the scheduler: the day's timetable under the
  // scheduler's page, shown and hidden. With the scheduler not on screen, it comes with its timetable.
  function toggleCalendar() {
    if (scheduler && detailOpen) setCalendarOpen((v) => !v);
    else {
      setCalendarOpen(true);
      toggleScheduler();
    }
  }
  const closePeek = () => {
    setPeek(null);
    setPeekFileRel(null);
  };
  // d on a file asks in a popup; confirming (d again, or the button) deletes it and moves the highlight to its neighbour.
  // The same popup asks before a run's record is removed (`record`, see forgetRecord).
  const [removingFile, setRemovingFile] = useState(null); // { hook, list, file, setRel } or { hook, record }
  const deleteFile = (hook, list, file, setRel) => setRemovingFile({ hook, list, file, setRel });
  const confirmDeleteFile = async () => {
    const { hook, list, file, setRel, record } = removingFile;
    setRemovingFile(null);
    if (record) {
      const runs = hook.runs;
      const i = runs.findIndex((r) => r.folder === record.folder);
      if (!(await hook.forgetRun(record.folder))) return;
      if (pickedRun === record.folder) selectRun((runs[i + 1] || runs[i - 1])?.folder || null);
      return;
    }
    const i = list.indexOf(file);
    if (await hook.remove(file)) setRel((list[i + 1] || list[i - 1] || null)?.rel ?? null);
  };
  // The file shown in the preview, in the list it came from (the task preview's, else the panel's):
  // d, or the preview's delete button, deletes it as d on a file chosen in that list does (asking
  // first); the preview closes once it is gone and the highlight moves to its neighbour. Null for
  // a file from elsewhere (the task editor's), which the preview cannot delete.
  const previewList = creating ? [] : peek ? peekFiles : fileList;
  const previewEntry = preview ? previewList.find((f) => f.rel === preview.rel) : null;
  const deletePreviewFile = previewEntry
    ? () =>
        deleteFile(peek ? peekAttachments : attachments, previewList, previewEntry, (rel) => {
          (peek ? setPeekFileRel : setFileRel)(rel);
          closePreview();
        })
    : null;

  // The brain on the panel shows and hides the prompt under the task's text, the one on the preview
  // the prompt there, each on its own (and kept across sessions, as the panes are); hidden, the
  // keyboard is back on the task's text (in the preview only when it was on the prompt: a file
  // chosen there, or nothing yet, stays). Opening it makes the task's prompt.txt, blank, when it has
  // none (see makePrompt); emptying a prompt that had a text deletes it (see savePrompt).
  function showPrompt(open) {
    setPromptOpen(open);
    if (open) makePrompt(attachments);
    else {
      setSection("task");
      setPickedRun(null); // the runs under the prompt go with it, and its checkboxes
      setPickedCheck(null);
    }
  }
  // A blank prompt.txt for the task of `hook` (a useTaskFiles) when it has none (null: read, and no
  // file); the folder is re-read after, so the other reader of it (panel or preview) shows it too.
  async function makePrompt(hook) {
    if (hook.prompt === null && (await hook.savePrompt(""))) setLoads((n) => n + 1);
  }

  // The text the keyboard is on in the panel, also when a text is clicked into: the task's or its
  // prompt's, which takes the highlight off an attachment or a run record. `detailSection` is what
  // the panel shows as such: null while an attachment or a record is chosen, the task's text while
  // the prompt is hidden.
  const selectSection = (area) => {
    setSection(area);
    setFileRel(null);
    setPickedRun(null);
    setPickedCheck(null);
  };
  const detailSection = selectedFile || pickedRecord || checkAt !== null ? null : promptOpen ? section : "task";

  // The prompt edited under the task's text, in the panel or the preview, its prompt.txt: typing
  // overwrites the file, and a text emptied (blank) deletes it (see useTaskFiles.savePrompt). `hook` is the
  // editor's useTaskFiles; the folder is re-read after, so the other one shows the new prompt too.
  // `auto`: saved by itself as the typing rested, which goes without the "Saved" toast. Resolves to
  // whether it was saved.
  async function savePrompt(hook, task, text, auto = false) {
    if (!auto) showToast(t("toast.saving"), null);
    if (!(await hook.savePrompt(text.trim() ? text : null))) return false;
    setLoads((n) => n + 1);
    if (!auto) showToast(t("toast.saved"));
    return true;
  }
  const openFile = (file, task = selected) => {
    if (previewKind(file.name)) setPreview({ ...file, space: task.space });
    else window.open(api.fileUrl(task.space, file.rel), "_blank", "noreferrer");
  };

  // One step of the list's selection, for j / k and the wheel. Above the first row there is a
  // "nothing chosen" state: up from the first row drops the selection, as esc does, further up
  // stays there, and down from there comes back to the first row.
  function stepListSelection(name) {
    setGroupKeys([]);
    if (["k", "up"].includes(name) && selectedIndex <= 0) setSelectedKey(null);
    else {
      const move = moveIndex(name, selectedIndex, visible.length);
      if (move >= 0) setSelectedKey(visible[move].key);
    }
  }

  // The wheel over the task list moves the selection, which scrolls itself into view. (The board
  // scrolls as usual.)
  const [scrollEl, setScrollEl] = useState(null);
  useWheelSteps(scrollEl, (dir) => {
    stepListSelection(dir > 0 ? "down" : "up");
    setPane("tasks");
  });

  // Edit a task in the panel: select it, show the panel and put the caret in its text (or, with
  // `area` "prompt", in its prompt, which is shown).
  const openEditor = (task, area = "task") => {
    setSelectedKey(task.key);
    setScheduler(false); // the panel is back in place of the scheduler
    setDetailOpen(true);
    setPane("detail");
    setFocusing({ key: task.key, area });
  };

  // Set the status of `list`, one task or several chosen together. A subtask goes before its task,
  // whose folder takes it along when it moves. The tasks stay selected (and chosen) in their new places.
  async function setStatus(list, status) {
    const moved = new Map(); // key before -> key after
    try {
      for (const task of [...list].sort((a, b) => b.rel.length - a.rel.length)) {
        const { task: updated } = await api.setStatus(task.space, task.rel, status);
        moved.set(task.key, keyOf(task.space, updated.rel));
      }
    } catch (e) {
      showToast(e.message);
    }
    if (!moved.size) return;
    const at = (k) => moved.get(k) ?? k;
    if (list.length > 1) {
      setGroupKeys((g) => g.map(at));
      setSelectedKey((k) => k && at(k));
    } else {
      setGroupKeys([]);
      setSelectedKey(at(list[0].key));
    }
    try {
      await reload();
    } catch (e) {
      showToast(e.message);
    }
  }

  // Files dropped on the list (see TaskList): the new task editor opens with them attached, for a
  // subtask of the row they were dropped on, or (target null, on the blank area) for a task in the
  // folder on the right, when one can be added there.
  function dropFiles(target, files) {
    if (target) setCreating({ space: target.space, dir: target.rel, status: "todo", parent: target, files });
    else if (canAdd) setCreating({ space, dir, status: "todo", parent: null, files });
  }

  // A drag in the list (see TaskList): `list` into `target`, as its subtasks, or with target null
  // out to the top of the list (this folder, or the space's root in a list of several), each with
  // its status and its own subtasks. The tasks stay selected (and chosen) in their new places.
  async function moveTasks(list, target) {
    const parentOf = (rel) => {
      const parts = rel.split("/").slice(0, -1);
      if (BOARD_STATUSES.includes(parts.at(-1))) parts.pop();
      return parts.join("/");
    };
    const into = target ? target.rel : data.dir;
    const moving = list.filter((task) => (target ? parentOf(task.rel) !== into : task.depth > 0));
    const moved = new Map(); // key before -> key after
    try {
      for (const task of moving) {
        const { task: updated } = await api.moveTask(task.space, task.rel, into);
        moved.set(task.key, keyOf(task.space, updated.rel));
      }
    } catch (e) {
      showToast(e.message);
    }
    if (!moved.size) return;
    const at = (k) => moved.get(k) ?? k;
    setGroupKeys((g) => g.map(at));
    setSelectedKey((k) => k && at(k));
    try {
      await reload();
    } catch (e) {
      showToast(e.message);
    }
  }

  // Files dropped on a work or repository of the tree (see SpaceTree): the new task editor opens
  // with them attached, for a task at the top of that space; what is shown stays as it is.
  function dropFilesToSpace(to, files) {
    const origin = (works || []).find((w) => w.work === to.work)?.origin || "";
    setCreating({ space: { origin, work: to.work, repository: to.repository }, dir: "", status: "todo", parent: null, files });
  }

  // A drag from the list onto a work or repository of the tree (see SpaceTree): the tasks of `keys`
  // go to the top of that space, each with its status and its own subtasks (one under another of
  // them goes along with it). Those still in the list stay selected in their new places.
  async function moveTasksToSpace(keys, to) {
    const dragged = tasks.filter((task) => keys.includes(task.key));
    const sameSpace = (s) => s.work === to.work && (s.repository || "") === to.repository;
    const moving = dragged.filter(
      (task) =>
        !dragged.some((d) => task.key.startsWith(`${d.key}/`)) && !(sameSpace(task.space) && task.depth === 0),
    );
    const moved = new Map(); // key before -> key after
    try {
      for (const task of moving) {
        const { task: updated } = await api.moveTask(task.space, task.rel, "", to);
        moved.set(task.key, keyOf(to, updated.rel));
      }
    } catch (e) {
      showToast(e.message);
    }
    if (!moved.size) return;
    const at = (k) => moved.get(k) ?? k;
    setGroupKeys((g) => g.map(at));
    setSelectedKey((k) => k && at(k));
    try {
      await reload();
    } catch (e) {
      showToast(e.message);
    }
  }

  // x / p / w, and the list's checkbox: on the task, or on all the chosen tasks when it is one of
  // them, each set as the task itself goes (done, or back to todo when it is done already).
  const toggleStatus = (task, status) =>
    setStatus(chosenKeys.has(task.key) ? chosen : [task], task.status === status ? "todo" : status);
  const toggleDone = (task) => toggleStatus(task, "done");
  const togglePending = (task) => toggleStatus(task, "pending");
  const toggleAbort = (task) => toggleStatus(task, "aborted");

  const goTo = (rel) => setSearchParams(rel ? { dir: rel } : {});

  // Into a task's folder, so its subtasks are the list (the board's subtasks button): in the
  // task's own space, since a list of several spaces has no folder of its own.
  function enterTask(task) {
    const { origin: o, work: w, repository: r } = task.space;
    navigate({ pathname: api.spacePath(o, w, r), search: `?${new URLSearchParams({ dir: task.rel })}` });
  }

  // Up one folder, selecting the task we came out of; at the top, over to the tree.
  function goUp() {
    if (data.isRoot) {
      setTreeOpen(true);
      setPane("tree");
      return;
    }
    setSelectedKey(keyOf(space, data.dir));
    goTo(data.parent || "");
  }

  // The text edited in the task panel. A new first line renames the folder; the task stays
  // selected under its new rel unless another one was picked meanwhile.
  async function saveText(task, text) {
    showToast(t("toast.saving"), null);
    try {
      const {
        task: { rel },
      } = await api.saveTaskText(task.space, task.rel, text);
      const key = keyOf(task.space, rel);
      setSelectedKey((k) => (k === task.key ? key : k));
      // the first line names the folder, so a preview of this task follows the rename
      setPeek((p) => (p && p.key === task.key ? { ...p, key, rel, details: text } : p));
      await reload();
      showToast(t("toast.saved"));
    } catch (e) {
      showToast(e.message, 4000);
    }
  }

  // The task dialog saved on an existing task: its text when it changed (the first line names the
  // folder, so the task may move), and, with the Prompt area shown (`prompt` not null), its
  // prompt.txt: written when it changed, removed when emptied. The dialog closes, unless `keep`
  // (cmd/ctrl+s): it is then of the task as saved. With `execute` Claude Code then runs on the
  // task, as its run button would.
  async function saveEdited(task, { text, prompt, execute, keep }) {
    setSaving(true);
    showToast(t("toast.saving"), null);
    try {
      let rel = task.rel;
      if (text !== (task.details ?? "")) rel = (await api.saveTaskText(task.space, task.rel, text)).task.rel;
      if (prompt !== null) {
        const had = peekAttachments.prompt;
        if (!prompt.trim()) {
          if (had != null) await api.deleteTaskPrompt(task.space, rel);
        } else if (prompt !== had) await api.saveTaskPrompt(task.space, rel, prompt);
      }
      const key = keyOf(task.space, rel);
      setSelectedKey((k) => (k === task.key ? key : k));
      if (key !== task.key && promptFilesRef.current[task.key]) {
        // renamed: the files dropped under its prompt follow it
        const moved = promptFilesRef.current[task.key];
        putPromptFiles(task.key, null);
        putPromptFiles(key, moved);
      }
      if (keep) {
        // the first line names the folder, so the dialog follows the rename; the prompt is read again
        setPeek((p) => (p && p.key === task.key ? { ...p, key, rel, details: text } : p));
        setLoads((n) => n + 1);
      } else closePeek();
      await reload();
      showToast(t("toast.saved"));
      if (execute) {
        const reason = noRunnerOf(task.space);
        if (reason) showToast(reason, 5000);
        else openRun({ ...task, rel, key, details: text });
      }
    } catch (e) {
      showToast(e.message, 4000);
    } finally {
      setSaving(false);
    }
  }

  // The new task dialog's Execute: Claude Code runs with the prompt in the folder the task would
  // have been in, on no task (the text typed, when there is one, is its context), and none is
  // created. The dialog closes and the run shows, in a run dialog of its own.
  async function executeOnly({ text, prompt, after }) {
    const inSpace = creating.space;
    setSaving(true);
    const run = await ai.startIn(inSpace, { prompt, text, after });
    setSaving(false);
    if (!run) return;
    setCreating(null);
    setMachineRunId(run.id);
  }

  // `prompt`: the text of the editor's Prompt area when it is shown (null: hidden), which, unless
  // blank, becomes the task's prompt.txt; with `execute` ("Save & Execute") Claude Code then runs on the task, as its run
  // button would (asking which machine first, when two sync its folder). `keep` (cmd/ctrl+s): the
  // dialog stays open, from then on the new task's. `after`: what the dialog's checkboxes under the
  // prompt say Claude does with its changes once done ("branch", "push", "pr", joined by commas, or null). `promptFiles`: the
  // files dropped under the prompt there, which wait under the new task's prompt for its next run.
  async function saveEditor({ text, files = [], prompt = null, execute = false, keep = false, after = null, promptFiles: given = [] }) {
    setSaving(true);
    showToast(t("toast.saving"), null);
    // the new task goes where the editor was opened for: the folder on the right (in a work's
    // list, the work's own tasks), or the folder of the task it is a subtask of
    const { space: inSpace, dir: inDir, status } = creating;
    try {
      const { task: created } = await api.createTaskText(inSpace, inDir, text);
      let rel = created.rel;
      if (status !== "todo") {
        try {
          const { task: updated } = await api.setStatus(inSpace, rel, status);
          rel = updated.rel;
        } catch (e) {
          setCreating(null);
          await reload();
          showToast(e.message, 5000);
          return;
        }
      }
      // the task exists now, so a failed upload must not keep the editor open for a second create
      try {
        for (const f of files) await api.uploadFile(inSpace, rel, f);
      } catch (e) {
        showToast(t("toast.createdUploadFailed", { error: e.message }), 5000);
      }
      const withPrompt = prompt !== null && !!prompt.trim();
      let run = execute && withPrompt;
      if (withPrompt) {
        try {
          await api.saveTaskPrompt(inSpace, rel, prompt);
        } catch (e) {
          run = false; // created, but without its prompt: nothing to execute
          showToast(e.message, 5000);
        }
      }
      putPromptFiles(keyOf(inSpace, rel), given);
      setCreating(null);
      if (keep) {
        // a second save must not create it again: the dialog is the task's from here on
        setPeekPromptOpen(prompt !== null);
        setPeek({ ...created, space: inSpace, rel, key: keyOf(inSpace, rel), details: text });
      }
      setSelectedKey(keyOf(inSpace, rel));
      await reload();
      showToast(t("toast.created"));
      if (run) {
        const reason = noRunnerOf(inSpace);
        if (reason) showToast(reason, 5000);
        else openRun({ ...created, space: inSpace, rel, key: keyOf(inSpace, rel) }, null, after);
      }
    } catch (e) {
      showToast(e.message, 4000);
    } finally {
      setSaving(false);
    }
  }

  // Remove an origin, a work or a repository from taskmgr.json; leave the space on the right when
  // it was in it.
  async function confirmRemove() {
    const { origin: o, work: w, repository: r } = removing;
    const kind = o ? "origin" : r ? "repository" : "work";
    const showing = o
      ? origin === o || (!!work && works.find((x) => x.work === work)?.origin === o)
      : work === w && (!r || repository === r);
    setDeleting(true);
    try {
      setSpaces(o ? await api.deleteOrigin(o) : r ? await api.deleteRepository(w, r) : await api.deleteWork(w));
      setRemoving(null);
      if (showing) navigate("/", { replace: true });
      showToast(t(`${kind}.deleted`));
    } catch (e) {
      showToast(e.message, 4000);
    } finally {
      setDeleting(false);
    }
  }

  async function confirmDelete() {
    if (!confirm) return;
    setDeleting(true);
    try {
      await api.deleteTask(confirm.space, confirm.rel);
      // select the row above the deleted one, as the terminal does
      const i = visible.findIndex((t) => t.key === confirm.key);
      setSelectedKey(visible[Math.max(0, i - 1)]?.key ?? null);
      setConfirm(null);
      if (peek?.key === confirm.key) closePeek(); // deleted from its preview: nothing left to show
      await reload();
      showToast(t("toast.deleted"));
    } catch (e) {
      showToast(e.message, 4000);
    } finally {
      setDeleting(false);
    }
  }

  // Why a folder of the space cannot be opened in front of the user, for a toast; null when it can.
  // On a page served by this computer the server opens it here. On a server's page it opens only on
  // the machine this browser is on (see @utils/here), when that machine syncs the folder: anywhere
  // else nobody here would see it, so nothing is opened and the toast says so.
  const notHere = (sp) => {
    if (isLocalPage()) return null;
    const here = getHere();
    const machines = runMachinesOf(sp).map((m) => m.name);
    if (here && machines.includes(here)) return null;
    // which computer it is on is not said: a folder may be synced by several
    return machines.length && !here ? `${t("toast.notHere")} ${t("toast.sayHere")}` : t("toast.notHere");
  };

  async function openFolder(task) {
    const why = notHere(task.space);
    if (why) return showToast(why, 6000);
    try {
      await api.openInFileManager(task.space, task.rel);
      showToast(t("toast.opened"));
    } catch (e) {
      showToast(e.message, 4000);
    }
  }

  async function openSpaceFolder(target) {
    const why = notHere(target);
    if (why) return showToast(why, 6000);
    try {
      await api.openSpaceFolder(target);
      showToast(t("toast.opened"));
    } catch (e) {
      showToast(e.message, 4000);
    }
  }

  // Programming: whether the source code of a space can be opened in VS Code. Only a repository
  // has any: one with a source path here, or one synced from a machine, whose own taskmgr.json
  // says where its source code is (a pushed copy has no source path here; that machine says so
  // when it has none either).
  const canCode = (sp) => {
    const entry = sp?.repository ? runSpaceOf(sp) : null;
    return !!entry && (!!entry.sourcePath || !!entry.remote);
  };

  // Open the source code of the space's repository in VS Code, on the computer its folder would
  // be opened on (see notHere). `sp` is a task's space, or a repository of the tree.
  async function openCode(sp) {
    if (!canCode(sp)) return showToast(t("toast.noSource"), 4000);
    const why = notHere(sp);
    if (why) return showToast(why, 6000);
    try {
      await api.openSpaceCode(sp);
      showToast(t("toast.openedCode"));
    } catch (e) {
      showToast(e.message, 4000);
    }
  }
  const openTaskCode = (task) => openCode(task.space);

  async function createSpaceFolder() {
    try {
      setSpaces(await api.createSpaceFolder(space));
      await load();
      showToast(t("toast.folderCreated"));
    } catch (e) {
      showToast(e.message, 4000);
    }
  }

  // A row dragged to a new place in the tree (see SpaceTree): { kind: "origin", origin }, { kind:
  // "work", work } or { kind: "repository", work, name }, with `before` the name of the sibling it
  // goes before (null: last).
  async function moveSpace({ kind, origin, work, name, before }) {
    try {
      if (kind === "origin") setSpaces(await api.moveOrigin(origin, before));
      else if (kind === "work") setSpaces(await api.moveWork(work, before));
      else setSpaces(await api.moveRepository(work, name, before));
    } catch (e) {
      showToast(e.message, 4000);
    }
  }

  function runCommand(raw) {
    const cmd = raw.trim();
    if (!cmd) return;
    if (cmd === "h" || cmd === "help") setHelp(true);
    // a page cannot close its own tab, so quitting means logging out
    else if (cmd === "q" || cmd === "quit") logout();
    else showToast(t("toast.notCommand", { cmd }));
  }

  // An origin, or a work without a tasks folder of its own, has nowhere to add to.
  const workRoot = (works || []).find((w) => w.work === work)?.root;
  const canAdd = !!space && !loadError && (!!repository || !!workRoot);
  // Where a new task can go, for the path in the new task editor: each work with a tasks folder of
  // its own, and each repository.
  const addSpaces = useMemo(
    () =>
      (treeWorks || []).flatMap((w) => [
        ...(w.root ? [{ origin: w.origin, work: w.work }] : []),
        ...(w.repositories || []).map((p) => ({ origin: w.origin, work: w.work, repository: p.name })),
      ]),
    [treeWorks],
  );

  // Open the new task editor: for a subtask of `parent` (in its folder, in its space), by default
  // the selected task, or, with none selected, for a task in the folder on the right.
  function openCreator(status = "todo", parent = selected) {
    if (parent) setCreating({ space: parent.space, dir: parent.rel, status, parent });
    else if (canAdd) setCreating({ space, dir, status, parent: null });
  }

  // A day clicked in the calendar view: the scheduler takes the right pane, on that day, with its
  // timetable shown. A folded right pane stays folded: the day is there once it is opened.
  function showDay(date) {
    setAskedDay({ date });
    setCalendarOpen(true);
    if (schedulerAsked) setScheduler(true);
    else setEmptyTask(false);
  }
  // The view in the middle, and the keyboard on it. The calendar brings the scheduler to the right
  // pane with it (c, v or the header's buttons): the days beside their month. A folded right pane
  // stays folded, with the scheduler in it.
  function showView(next) {
    setView(next);
    if (next === "calendar") {
      showScheduler(true, false);
      setCalendarEnters((n) => n + 1); // the keyboard goes into the month, on the scheduler's day
    }
    setPane(next === "board" ? (selected ? boardStatus(selected) : boardStatuses[0]) : "tasks");
  }
  // v: the next view, list > progress > calendar > list.
  function toggleView() {
    showView(VIEWS[(VIEWS.indexOf(view) + 1) % VIEWS.length]);
  }

  const boardPane = boardStatuses.includes(pane) ? pane : selected ? boardStatus(selected) : boardStatuses[0];

  function selectBoardColumn(status, row = 0) {
    const cards = visible.filter((task) => boardStatus(task) === status);
    setPane(status);
    setSelectedKey(cards[Math.min(row, cards.length - 1)]?.key ?? null);
  }

  function moveBoardColumn(step) {
    const areas = ["tree", ...boardStatuses, "detail"];
    const current = ["tree", "detail"].includes(pane) ? pane : boardPane;
    const target = areas[Math.max(0, Math.min(areas.length - 1, areas.indexOf(current) + step))];
    if (target === current) return;
    if (target === "tree") {
      setTreeOpen(true);
      setPane("tree");
      return;
    }
    if (target === "detail") {
      setDetailOpen(true);
      setPane("detail");
      return;
    }
    const cards = visible.filter((task) => boardStatus(task) === boardPane);
    const row = Math.max(
      0,
      cards.findIndex((task) => task.key === selectedKey),
    );
    selectBoardColumn(target, row);
  }

  function moveListPane(step) {
    const areas = ["tree", "tasks", "detail"];
    const current = areas.includes(pane) ? pane : "tasks";
    const target = areas[Math.max(0, Math.min(areas.length - 1, areas.indexOf(current) + step))];
    if (target === current) return;
    if (target === "tree") setTreeOpen(true);
    if (target === "detail") {
      setDetailOpen(true);
    }
    setPane(target);
  }

  function toggleTreePane() {
    const next = !treeOpen;
    setTreeOpen(next);
    if (!next && pane === "tree") setPane(view === "board" ? boardPane : "tasks");
  }

  function toggleDetailPane(focusWhenOpening = true) {
    const next = !detailOpen;
    setDetailOpen(next);
    if (next) {
      if (focusWhenOpening) setPane("detail");
    } else if (pane === "detail") setPane(view === "board" ? boardPane : "tasks");
  }

  useEffect(() => {
    const onLayoutKeyDown = (e) => {
      if (e.defaultPrevented || e.repeat || (e.code !== "KeyB" && e.key.toLowerCase() !== "b")) return;
      if (e.metaKey && e.altKey && !e.ctrlKey && !e.shiftKey) {
        e.preventDefault();
        toggleDetailPane(false);
      } else if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey) {
        e.preventDefault();
        toggleTreePane();
      }
    };
    document.addEventListener("keydown", onLayoutKeyDown);
    return () => document.removeEventListener("keydown", onLayoutKeyDown);
  });

  // cmd+c (ctrl+c elsewhere) with a task selected copies its id as `tm run` takes it,
  // "repository:202610241655" or "work:202610241655", and says so. The browser keeps the key while
  // text is selected or a text field has the caret, so copying text still works, and the modals
  // keep it too. The toast is red when the name before the colon is one `tm run` cannot tell
  // apart (see ambiguousRunNames): the id copied all the same, so the user knows to say which.
  const ambiguousNames = useMemo(() => ambiguousRunNames(works), [works]);
  useEffect(() => {
    const onCopyKeyDown = (e) => {
      if (e.defaultPrevented || e.repeat || (e.code !== "KeyC" && e.key.toLowerCase() !== "c")) return;
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey || isTyping(e)) return;
      if (!selected || window.getSelection?.()?.toString()) return;
      if (creating || confirm || removingFile || configOpen || editingWork || editingOrigin || adding || editingRepository || spacePeekEntry || analysisOpen || machinesOpen || machineRunId || pickRun || runKey !== null || command !== null) return;
      e.preventDefault();
      const id = runId(selected);
      copyText(id).then((ok) => {
        if (!ok) showToast(t("toast.copyFailed"), 1800, "bottom", "error");
        else if (ambiguousNames.has(runName(selected.space))) showToast(t("toast.copiedAmbiguous", { id, name: runName(selected.space) }), 4000, "bottom", "error");
        else showToast(t("toast.copied", { id }));
      });
    };
    document.addEventListener("keydown", onCopyKeyDown);
    return () => document.removeEventListener("keydown", onCopyKeyDown);
  });

  // On the tree: j / k move through the spaces (the right side follows), l / enter go over to
  // the tasks. a, i, e, o and d are the buttons of the row the tree is on: a adds into it (a work into
  // an origin, a repository into a work, also from one of its repositories; an origin from "All
  // origins"), i edits it, e is programming on a repository (its source code in VS Code) and edits
  // an origin or a work, which have none, o opens its folder and d removes it, once confirmed.
  // space opens the row's preview: its description and what else it has ("All origins" has none).
  function treeKey(name) {
    const i = spaces.findIndex((s) => s.to === spaceTo);
    const move = moveIndex(name, i, spaces.length);
    if (move !== null) {
      if (move >= 0) {
        selectSpace(spaces[move].to, true);
        // the calendar is of no space in particular: the tasks of the one moved to are shown
        // instead, in the list (the progress view stays); the keyboard stays on the tree
        if (view === "calendar") setView("list");
      }
      return true;
    }
    if (name === "space") {
      if (spaces[i]?.group || spaces[i]?.item) setSpacePeek(spaces[i].to);
      return true;
    }
    if (["a", "e", "i", "o", "d"].includes(name)) {
      const { group: g, item: w, repository: p } = spaces[i] || {};
      if (name === "e" && p) {
        openCode({ work: w.work, repository: p.name });
        return true;
      }
      if (name === "i") name = "e";
      if (name === "a") setAdding(w ? { type: "repository", work: w.work } : g ? { type: "work", origin: g.origin } : { type: "origin" });
      else if (name === "e") editSpace(spaces[i] || {});
      else if (p) {
        if (name === "o") openSpaceFolder({ work: w.work, repository: p.name });
        else setRemoving({ work: w.work, repository: p.name });
      } else if (w) {
        if (name === "o") w.root && openSpaceFolder({ work: w.work });
        else setRemoving({ work: w.work });
      } else if (g && name === "d") setRemoving({ origin: g.origin });
      return true;
    }
    if (["l", "right", "enter"].includes(name)) {
      if (view === "board") selectBoardColumn(boardStatuses[0]);
      else setPane("tasks");
      return true;
    }
    return false;
  }

  // The terminal's key bindings (see cli.js); :h lists them.
  useShortcuts((name, e) => {
    if (
      confirm ||
      removing ||
      removingFile ||
      configOpen ||
      editingWork ||
      editingOrigin ||
      adding ||
      editingRepository ||
      analysisOpen ||
      (machinesOpen && !preview) || // a file given there, previewed over it: the preview's keys
      machineRunId ||
      command !== null
    )
      return false;
    if (spacePeekEntry) {
      // The preview of a row of the tree: j / k step to the next / previous row that has one (the
      // tree follows), i / e open its edit dialog over it (saving is back here); space, enter and
      // q close it, as they close a file's preview.
      const list = spaces.filter((x) => x.group || x.item);
      const move = moveIndex(name, list.indexOf(spacePeekEntry), list.length);
      if (move !== null) {
        if (move >= 0 && list[move] !== spacePeekEntry) {
          setSpacePeek(list[move].to);
          selectSpace(list[move].to, true);
        }
        return true;
      }
      if (["i", "e"].includes(name)) editSpace(spacePeekEntry);
      else if (["space", "enter", "q"].includes(name)) setSpacePeek(null);
      else return false;
      return true;
    }
    if (pickRun) {
      // The machines a task can run on: j / k walk them, enter runs the task on the one they are on.
      const move = moveIndex(name, 1, 3); // 0: up, 2: down, null: another key
      if (move !== null) {
        movePick(move - 1);
        return true;
      }
      if (name === "enter") {
        confirmPick(pickRun.index);
        return true;
      }
      return false;
    }
    if (runKey !== null && runFile) {
      // A file previewed from the run dialog (one given with the run, opened from its transcript):
      // q, enter and space close it, as they close a file's preview.
      if (!["q", "enter", "space"].includes(name)) return false;
      setRunFile(null);
      return true;
    }
    if (runKey !== null) {
      // The run dialog: space and q close it, as they close a file's preview.
      if (!["q", "space"].includes(name)) return false;
      closeRun();
      return true;
    }
    if (preview) {
      // j / k step to the next / previous file of the task the preview came from
      const list = (creating || preview.local ? [] : peek ? peekFiles : fileList).filter((f) => !f.isDir && previewKind(f.name));
      const move = moveIndex(name, list.findIndex((f) => f.rel === preview.rel), list.length);
      if (move !== null) {
        if (move >= 0 && list[move].rel !== preview.rel) {
          const file = list[move];
          setPreview({ ...file, space: preview.space });
          (peek ? setPeekFileRel : setFileRel)(file.rel);
        }
        return true;
      }
      // e / i edit a text file, as they edit the task's text in its preview
      if (["e", "i"].includes(name) && previewKind(preview.name) === "text" && !preview.local) {
        setPreviewEditing(true);
        return true;
      }
      if (name === "d" && deletePreviewFile) {
        deletePreviewFile();
        return true;
      }
      if (!["q", "enter", "space"].includes(name)) return false;
      closePreview();
      return true;
    }
    // The task dialog, new task or existing: its own keys (see TaskEditorModal).
    if (creating || peek) return editorKeys.current?.(name) ?? false;
    // the help closes with the keys that close it in the terminal
    if (help) {
      if (!["q", "enter", "space"].includes(name)) return false;
      setHelp(false);
      return true;
    }
    // cmd+down goes into the selected task (its subtasks are the list), cmd+up back out to the
    // folder above, as in the Finder; at the top cmd+up does nothing.
    if (name === "cmd+down") {
      if (selected && pane !== "tree") enterTask(selected);
      return true;
    }
    // On the scheduler (h / l get there as they get to the task panel) its keys come first: those
    // that go into its text, and those of one of its tasks while it is chosen (see Scheduler). The
    // rest are the page's, and the selected task's, as on the list.
    if (pane === "detail" && scheduler && schedulerKeys.current?.(name)) return true;
    if (name === "cmd+up") {
      if (!data.isRoot) goUp();
      return true;
    }
    // backspace goes to the parent path, one step each time: out of a task's subtasks to the folder
    // above, then from a repository to its work, from a work to its origin, and from an origin (or
    // a work without one) to "All origins", where it stops.
    if (name === "backspace") {
      if (!data.isRoot) goUp();
      else if (repository) selectSpace(api.spacePath(origin, work));
      else if (work && origin) selectSpace(api.originPath(origin));
      else selectSpace(api.allPath);
      return true;
    }
    if (name === "Tab") {
      if (pane !== "tree") {
        setTreeOpen(true);
        setPane("tree");
      } else if (view === "board") selectBoardColumn(boardStatuses[0]);
      else setPane("tasks");
      return true;
    }
    if (name === "/") {
      // a new search: what the box still had from the last one is dropped
      setQuery("");
      setHitIndex(-1);
      searchRef.current?.focus();
      return true;
    }
    // r reads the page again and m opens the Machine runs dialog, as the header's buttons do
    if (name === "r") {
      refresh();
      return true;
    }
    // shift+r goes to the other page of the two, as the link at the right end of the status bar does:
    // from this computer's page to the server it syncs with, from the server's to this computer's
    if (name === "R") {
      const url = getHereUrl() || syncServerUrl;
      if (url) window.location.assign(url);
      return true;
    }
    if (name === "m") {
      setMachinesOpen(true);
      return true;
    }
    // u opens the first url of the text the keyboard is on, in a new tab: on the tree the row's
    // description (an origin's, a work's or a repository's), else the selected task's text, in the
    // list and in the panel alike (the scheduler has its own u: undo)
    if (name === "u") {
      if (pane === "detail" && scheduler) return false;
      const { group: g, item: w, repository: p } = (pane === "tree" && spaces.find((s) => s.to === spaceTo)) || {};
      const text = pane === "tree" ? (p || w || g)?.description : selected?.details;
      const url = findUrls(text || "")[0]?.url;
      if (url) window.open(url, "_blank", "noopener,noreferrer");
      return true;
    }
    // g shows the selected task's prompt in the panel with the keyboard on it (not edited: enter
    // puts the caret in it), and hides it again (cmd/ctrl+enter in the prompt saves and runs it,
    // see TaskPanel; m opens Machine runs here)
    if (name === "g" || name === "G") {
      if (promptOpen) showPrompt(false); // again: hidden
      else if (selected) {
        showPrompt(true);
        selectSection("prompt");
        setScheduler(false); // the panel is back in place of the scheduler
        setDetailOpen(true);
        setPane("detail");
      }
      return true;
    }
    if (name === "v") {
      toggleView();
      return true;
    }
    // t shows the task in the right pane and s the scheduler, as the header's buttons do (t also
    // puts the task list back in the middle when the calendar is there; with no task selected the
    // pane says so). s opens the right pane when it was folded; t does not: the task is in it when
    // it is opened again
    if (name === "t" || name === "s") {
      showScheduler(name === "s", name === "s");
      if (name === "t" && view === "calendar") showView("list");
      return true;
    }
    // c puts the calendar (a month) in the middle, in place of the tasks, with the keyboard in the
    // month (h j k l move a day at once); again, it stays (t, or v, is back on the tasks)
    if (name === "c") {
      showView("calendar");
      return true;
    }
    // (the wide colon too: the one a Chinese or Japanese input method types)
    if (name === ":" || name === "：") {
      setCommand("");
      return true;
    }
    // (on the calendar, n adds an event, not a task: see MonthCalendar; a still adds a task)
    if (name === "n" && view === "calendar" && pane !== "detail" && pane !== "tree" && calendarKeys.current?.(name)) return true;
    if (name === "n" || (name === "a" && pane !== "tree")) {
      openCreator(view === "board" && boardStatuses.includes(pane) ? pane : "todo");
      return true;
    }
    // On the calendar its keys come first (into the month and through its days and their events,
    // see MonthCalendar): h and l are its own once the keyboard is in the month, the page's else.
    if (view === "calendar" && pane !== "detail" && pane !== "tree" && calendarKeys.current?.(name)) return true;
    // esc drops the selection, so the next a / n adds a task at the top, not a subtask
    if (name === "escape" && selected && pane !== "detail") {
      unselectAll();
      return true;
    }
    if (view !== "board" && ["h", "left", "l", "right"].includes(name)) {
      moveListPane(["h", "left"].includes(name) ? -1 : 1);
      return true;
    }
    if (pane === "tree") return treeKey(name);
    // On the calendar the keys of the tasks, which are not on screen, do nothing.
    if (view === "calendar" && pane !== "detail") return true;

    // cmd+enter anywhere on the prompt's part of the panel (its head, a checkbox or a run record under
    // it, by the keys or focused by a click) runs the prompt, as the ↵ under it does
    if (name === "cmd+enter" && promptOpen && selected) {
      const onPrompt = (pane === "detail" && (detailSection === "prompt" || checkAt !== null || pickedRecord)) || e.target.closest?.("[data-prompt-area]");
      if (!onPrompt) return false;
      promptSubmit.current?.();
      return true;
    }

    if (pane === "detail" && !scheduler) {
      // j / k walk the attachments; with the prompt shown, the task's text first, then its prompt
      // and the run records listed under it last, as the panel shows them, so the keyboard moves
      // from the text (where enter, e and i put the caret) down through the attachments to the
      // prompt and its runs. The highlight starts on the task's text then, else on nothing.
      const runRows = promptOpen && selected ? attachments.runs.map((r) => `run:${r.folder}`) : [];
      const checkRows = promptOpen && selected ? AFTER_SHOWN.map((_, i) => `check:${i}`) : [];
      const rows = promptOpen && selected ? ["task", ...fileList.map((f) => f.rel), "prompt", ...checkRows, ...runRows] : fileList.map((f) => f.rel);
      const at = selectedFile
        ? rows.indexOf(selectedFile.rel)
        : pickedRecord
          ? rows.indexOf(`run:${pickedRecord.folder}`)
          : checkAt !== null
            ? rows.indexOf(`check:${checkAt}`)
            : promptOpen && selected
              ? rows.indexOf(section)
              : -1;
      const move = moveIndex(name, at, rows.length);
      if (move !== null) {
        if (move >= 0) {
          const row = rows[move];
          if (row === "task" || row === "prompt") selectSection(row);
          else if (row.startsWith("run:")) selectRun(row.slice(4));
          else if (row.startsWith("check:")) selectCheck(Number(row.slice(6)));
          else selectFile(row);
        }
        return true;
      }
      if (selectedFile) {
        // on a folder, space / enter open and close it (one not synced has nothing to show), d does nothing
        if (["space", "enter"].includes(name)) {
          if (!selectedFile.isDir) openFile(selectedFile);
          else if (selectedFile.children) attachments.toggleDir(selectedFile.rel);
          return true;
        }
        if (name === "d") {
          if (selectedFile.isDir) return true;
          deleteFile(attachments, fileList, selectedFile, setFileRel);
          return true;
        }
        if (name === "escape") {
          setFileRel(null);
          return true;
        }
      } else if (checkAt !== null) {
        // a checkbox under the prompt: space / enter tick it or untick it
        if (["space", "enter"].includes(name)) {
          const step = AFTER_SHOWN[checkAt];
          setRunAfter((old) => withStep(old, step, !afterSteps(old).includes(step)));
          return true;
        }
        if (name === "d") return true;
        if (name === "escape") {
          setPickedCheck(null);
          return true;
        }
      } else if (pickedRecord) {
        // the record chosen: space / enter show it in the run dialog (space closes it again), d removes it
        if (["space", "enter"].includes(name)) {
          openRun(selected, pickedRecord.folder);
          return true;
        }
        if (name === "d") {
          forgetRecord(pickedRecord);
          return true;
        }
        if (name === "escape") {
          setPickedRun(null);
          return true;
        }
      } else {
        if (name === "e") {
          if (selected) openTaskCode(selected);
          return true;
        }
        if (["enter", "i"].includes(name)) {
          if (selected) openEditor(selected, detailSection);
          return true;
        }
        if (name === "space") return true; // the preview is for the list; here nothing is chosen to open
        if (name === "d" && detailSection === "prompt") return true; // not the task: the prompt is not deleted
        // esc on the prompt (a first esc took the caret out of it, see PromptText): hidden, as g does
        if (name === "escape" && detailSection === "prompt") {
          showPrompt(false);
          return true;
        }
      }
    }

    if (view === "board" && ["h", "left", "l", "right"].includes(name)) {
      moveBoardColumn(["h", "left"].includes(name) ? -1 : 1);
      return true;
    }
    if (view === "board" && boardStatuses.includes(pane) && name === "i") {
      openCreator(pane);
      return true;
    }
    const movable = view === "board" ? visible.filter((task) => boardStatus(task) === boardPane) : visible;
    const moveFrom = view === "board" ? movable.findIndex((task) => task.key === selectedKey) : selectedIndex;
    const move = moveIndex(name, moveFrom, movable.length);
    if (move !== null) {
      // j / k over the tasks are on to the tasks: the task is back in place of the scheduler
      if (pane !== "detail" && wantScheduler) setScheduler(false);
      if (view === "list") stepListSelection(name); // with the "nothing chosen" state above the first row
      else if (move >= 0) {
        setGroupKeys([]);
        setSelectedKey(movable[move].key);
      }
      return true;
    }
    const t = selected;
    switch (name) {
      case "e":
        // programming: the task's repository, in VS Code
        if (t) openTaskCode(t);
        return true;
      case "i":
        if (t) openEditor(t);
        return true;
      case "space":
        if (t) setPeek(t);
        return true;
      case "enter":
        if (t) {
          if (view === "list") openEditor(t);
          else openFolder(t);
        }
        return true;
      case "o":
        // the selected task's folder, in the list, the progress view and the Task panel alike
        if (t) openFolder(t);
        return true;
      case "x":
        if (t) toggleDone(t);
        return true;
      case "p":
        if (t) togglePending(t);
        return true;
      case "w":
        if (t) toggleAbort(t);
        return true;
      case "d":
        if (t) setConfirm(t);
        return true;
      default:
        return false;
    }
  });

  const c = data.counts;
  const crumbClass = (active) => `${styles.crumb}${active ? ` ${styles.crumbActive}` : ""}`;

  let content;
  if (missing) {
    content = (
      <div className={styles.state}>
        <p className="muted">
          {t("home.folderNotFound")}{" "}
          <button type="button" className={styles.createFolder} onClick={createSpaceFolder}>
            ({t("home.createFolder")})
          </button>
        </p>
        <p className={`mono ${styles.missingPath}`}>{missing.root}</p>
      </div>
    );
  } else if (loadError) {
    content = (
      <div className={styles.state}>
        <p className={styles.error}>{loadError}</p>
        <button type="button" className="btn" onClick={load}>
          {t("common.retry")}
        </button>
      </div>
    );
  } else if (view === "board" && !(loading && listData.tasks.length === 0)) {
    // The board keeps its todo / done / pending columns (and the aborted column while aborted tasks
    // are shown) even with no tasks (or none matching).
    content = (
      <TaskBoard
        tasks={visible}
        statuses={boardStatuses}
        selectedKey={selected?.key}
        hoveredKey={hoveredTask}
        markedKey={scheduledTask}
        chosenKeys={chosenKeys}
        focusedStatus={boardStatuses.includes(pane) ? pane : null}
        onFocusStatus={setPane}
        onSelect={(t, e) => {
          setPane(boardStatus(t));
          selectTask(t, e);
        }}
        onPreview={setPeek}
        onMove={setStatus}
        onSubtasks={enterTask}
      />
    );
  } else {
    // The list keeps its column header even with no tasks (or none matching); the message for
    // that sits under the header.
    let empty = null;
    if (listData.tasks.length === 0) {
      empty = loading ? (
        <p className="muted">{t("common.loading")}</p>
      ) : (
        <>
          <p className="muted">{data.isRoot ? t("home.noTasks") : t("home.noSubtasks")}</p>
          {canAdd && (
            <button type="button" className="btn" onClick={() => openCreator()} title={withKey(t("header.newTask"), "a / n")}>
              <PlusIcon />
              {t("header.newTask")}
            </button>
          )}
        </>
      );
    } else if (visible.length === 0) {
      // every task here has a status that is not shown: named when it is one status, else "hidden"
      const hidden = [!showDone && "onlyDone", !showPending && "onlyPending", !showAbort && "onlyAbort"].filter(Boolean);
      // a search says nothing in the list, found or not; only the statuses hidden are said
      empty = searchQuery.trim() ? null : (
        <p className="muted">{t(hidden.length === 1 ? `home.${hidden[0]}` : "home.onlyHidden")}</p>
      );
    }
    content = (
      // a click on the blank area of the list (not on a task, nor a button in the empty message)
      // drops the selection, as esc does
      <div
        className={styles.scroll}
        ref={setScrollEl}
        onClick={(e) => !e.target.closest('[role="button"], button, a') && unselectAll()}
        // the wheel over the list is on to the tasks: the task is back in place of the scheduler
        onWheel={() => wantScheduler && setScheduler(false)}
      >
        <TaskList
          tasks={visible}
          selectedKey={selected?.key}
          hoveredKey={hoveredTask}
          markedKey={scheduledTask}
          chosenKeys={chosenKeys}
          focused={pane === "tasks"}
          onSelect={selectTask}
          onPreview={setPeek}
          onToggleDone={toggleDone}
          onMove={moveTasks}
          onDropFiles={dropFiles}
          dropToTop={canAdd}
          empty={empty}
        />
      </div>
    );
  }

  return (
    <div className={styles.app}>
      <header className={styles.header}>
        <div className={styles.brand}>
          <h1 className={styles.title}>
            <Link to={api.allPath} className={styles.titleLink}>
              taskmgr
            </Link>
          </h1>
        </div>

        <div className={styles.search}>
          <input
            ref={searchRef}
            className={`input ${styles.searchInput}`}
            value={query}
            readOnly={analyzing}
            data-pasted={pasted.length > 0}
            onPaste={(e) => {
              // files (an image, a file copied in the file manager): kept for enter, the box says their names
              const files = [...(e.clipboardData?.files || [])];
              if (!files.length) return;
              e.preventDefault();
              setQuery("");
              setPasted(files);
              setHistoryOpen(false);
              setHitIndex(-1);
            }}
            onChange={(e) => {
              setQuery(e.target.value);
              setPasted([]);
              setHistoryOpen(false);
              // a path (text with a slash) is after a work or repository: the first one is chosen
              setHitIndex(e.target.value.includes("/") ? 0 : -1);
            }}
            onFocus={() => {
              setSearchFocused(true);
              if (query.includes("/")) setHitIndex(0);
            }}
            onBlur={() => {
              setSearchFocused(false);
              setHistoryOpen(false);
              setHitIndex(-1);
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return; // an input method's own enter / arrows
              if (hitsOpen && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
                e.preventDefault();
                // Past either end is the box itself again (nothing chosen: enter goes to the tasks).
                const n = spaceHits.length + 1;
                setHitIndex((i) => ((i + 1 + (e.key === "ArrowDown" ? 1 : n - 1)) % n) - 1);
                return;
              }
              // The empty box: the down arrow lists the past searches, the first one chosen.
              if (!query && searchHistory.length > 0 && (e.key === "ArrowDown" || (historyOpen && e.key === "ArrowUp"))) {
                e.preventDefault();
                const n = searchHistory.length + 1;
                setHitIndex((i) => (historyOpen ? ((i + 1 + (e.key === "ArrowDown" ? 1 : n - 1)) % n) - 1 : 0));
                setHistoryOpen(true);
                return;
              }
              if (e.key === "Enter") {
                e.preventDefault();
                searchEnter();
                return;
              }
              if (e.key !== "Escape") return;
              // esc empties the box (the list that was open is back) and leaves it
              setQuery("");
              setPasted([]);
              setHistoryOpen(false);
              setHitIndex(-1);
              e.currentTarget.blur();
              if (pane !== "tree") {
                const selectedTask = tasks.find((task) => task.key === selectedKey);
                const status = selectedTask
                  ? boardStatus(selectedTask)
                  : boardStatuses.includes(pane)
                    ? pane
                    : boardStatuses[0];
                setPane(view === "board" ? status : "tasks");
              }
            }}
            placeholder={pasted.length ? t("header.pastedFiles", { names: pasted.map((f) => f.name).join(", ") }) : t("header.filter")}
            aria-label={t("header.filterLabel")}
          />
          {(query || pasted.length > 0) && (
            <button
              type="button"
              className={styles.searchClear}
              onClick={() => {
                setQuery("");
                setPasted([]);
              }}
              aria-label={t("header.clearFilter")}
            >
              <XIcon />
            </button>
          )}
          <button
            type="button"
            className={styles.searchEnter}
            disabled={analyzing}
            onMouseDown={(e) => e.preventDefault()} // the box keeps the focus, and what is chosen under it
            onClick={searchEnter}
            aria-label={t("header.searchEnter")}
            title={t("header.searchEnter")}
          >
            <EnterIcon />
          </button>
          {historyShown && (
            <ul className={styles.searchHits} role="listbox">
              {searchHistory.map((text, i) => (
                <li
                  key={text}
                  role="option"
                  aria-selected={i === hitIndex}
                  data-selected={i === hitIndex}
                  title={text}
                  onMouseDown={(e) => e.preventDefault()} // the box keeps the focus until the click
                  onMouseEnter={() => setHitIndex(i)}
                  onClick={() => searchAgain(text)}
                >
                  {text}
                </li>
              ))}
            </ul>
          )}
          {hitsOpen && (
            <ul className={styles.searchHits} role="listbox">
              {spaceHits.map((hit, i) => (
                <li
                  key={hit.to}
                  role="option"
                  aria-selected={i === hitIndex}
                  data-selected={i === hitIndex}
                  title={[...hit.under, hit.name].join(" / ")}
                  onMouseDown={(e) => e.preventDefault()} // the box keeps the focus until the click
                  onMouseEnter={() => setHitIndex(i)}
                  onClick={() => openHit(hit)}
                >
                  {hit.under.length > 0 && <span className={styles.searchHitUnder}>{hit.under.join(" / ")} / </span>}
                  {hit.name}
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className={styles.actions}>
          {/* what the right pane shows, the task or the scheduler: neither chosen while it is folded */}
          <div className="segmented" role="group">
            {[
              [false, "scheduler.hide", "t", <TaskIcon key="i" />],
              [true, "scheduler.show", "s", <ScheduleIcon key="i" />],
            ].map(([on, label, key, icon]) => {
              const chosen = detailOpen && scheduler === on;
              return (
                <button
                  key={key}
                  type="button"
                  className="btn"
                  aria-pressed={chosen}
                  onClick={(e) => {
                    e.currentTarget.blur();
                    if (!chosen) showScheduler(on);
                  }}
                  title={withKey(t(label), key)}
                  aria-label={t(label)}
                >
                  {icon}
                </button>
              );
            })}
          </div>
          {/* the view in the middle (v goes on to the next) */}
          <div className="segmented" role="group">
            {[
              ["list", "header.listView", <ListIcon key="i" />],
              ["board", "header.boardView", <BoardIcon key="i" />],
              ["calendar", "header.calendarView", <CalendarIcon key="i" />],
            ].map(([v, label, icon]) => (
              <button
                key={v}
                type="button"
                className="btn"
                tabIndex={-1}
                aria-pressed={view === v}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => view !== v && showView(v)}
                title={withKey(t(label), "v")}
                aria-label={t(label)}
              >
                {icon}
              </button>
            ))}
          </div>
          <button type="button" className="btn" onClick={refresh} title={withKey(t("header.refresh"), "r")} aria-label={t("header.refresh")}>
            <RefreshIcon />
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => setAnalysisOpen(true)}
            title={t("analysis.title")}
            aria-label={t("analysis.title")}
          >
            <PieIcon />
          </button>
          <button
            type="button"
            className="btn"
            data-dot={machinesBusy}
            onClick={(e) => {
              e.currentTarget.blur();
              setMachinesOpen(true);
            }}
            title={withKey(t("machines.runTitle"), "m")}
            aria-label={t("machines.runTitle")}
          >
            <MonitorIcon />
          </button>
          <div className={styles.account}>
            <LanguageSwitcher />
            <UserMenu />
          </div>
        </div>
      </header>

      <div className={styles.body}>
        <aside className={styles.drawer} data-open={treeOpen} onMouseDown={() => setPane("tree")}>
          <SpaceTree
            works={refreshing ? null : treeWorks} // "Loading..." during a refresh, as before the first read
            origins={origins}
            error={worksError}
            activeTo={spaceTo}
            focused={pane === "tree"}
            showHidden={showHidden}
            hiddenCount={hiddenCount}
            onShowHidden={setShowHidden}
            onSelect={(to) => {
              selectSpace(to);
              // as with the keyboard (see treeKey): the calendar is of no space in particular,
              // so the tasks of the row clicked are shown in the list (the progress view stays)
              if (view === "calendar") setView("list");
            }}
            onEdit={() => setConfigOpen(true)}
            onAdd={setAdding}
            onEditWork={setEditingWork}
            onEditOrigin={setEditingOrigin}
            onEditRepository={setEditingRepository}
            onOpenFolder={openSpaceFolder}
            canCode={(p) => !!p.sourcePath || !!p.remote}
            onCode={openCode}
            onDelete={setRemoving}
            onMove={moveSpace}
            onMoveTasks={moveTasksToSpace}
            onDropFiles={dropFilesToSpace}
          />
        </aside>
        {/* The fold bars are never left focused (not in the tab order; the focus is let go after the
            click), so space and enter stay the page's keys. The click takes the focus first, so a
            text being edited in the panel is saved on the blur before the panel folds away. */}
        <button
          type="button"
          className={styles.toggle}
          tabIndex={-1}
          onClick={(e) => {
            e.currentTarget.blur();
            toggleTreePane();
          }}
          title={withKey(t(treeOpen ? "header.hideTree" : "header.showTree"), `${modKey}B`)}
          aria-label={t(treeOpen ? "header.hideTree" : "header.showTree")}
        >
          {treeOpen ? <ChevronLeftIcon /> : <ChevronRightIcon />}
        </button>

        <main className={styles.main} onMouseDown={() => setPane("tasks")}>
          {/* the calendar view is the whole middle: a month, of no space in particular */}
          {view === "calendar" && (
            <MonthCalendar reloadKey={loads} loading={refreshing} focused={pane === "tasks"} keysRef={calendarKeys} enterKey={calendarEnters} chosenDay={scheduler ? schedulerDay : null} onDay={showDay} chosenEvent={chosenEvent} onEvent={setChosenEvent} hoveredEvent={hoveredEvent} />
          )}
          {view !== "calendar" && (all || origin || space) && (
            <nav className={styles.section} aria-label={t("header.location")}>
              {(all || origin) && (
                <button
                  type="button"
                  className={crumbClass(!space)}
                  onClick={() => origin && space && selectSpace(api.originPath(origin))}
                  disabled={!space}
                >
                  {all ? t("tree.allOrigins") : origin}
                </button>
              )}
              {space && (
                <span className={styles.crumbItem}>
                  {origin && <span className={styles.crumbSep}>&gt;</span>}
                  <button
                    type="button"
                    className={crumbClass(!repository && data.isRoot)}
                    onClick={() => selectSpace(api.spacePath(origin, work))}
                  >
                    {work}
                  </button>
                </span>
              )}
              {repository && (
                <span className={styles.crumbItem}>
                  <span className={styles.crumbSep}>&gt;</span>
                  <button type="button" className={crumbClass(data.isRoot)} onClick={() => goTo("")}>
                    {repository}
                  </button>
                </span>
              )}
              {data.crumbs.map((cr, i) => {
                const active = i === data.crumbs.length - 1;
                return (
                  <span key={cr.rel} className={styles.crumbItem}>
                    <span className={styles.crumbSep}>&gt;</span>
                    <button type="button" className={crumbClass(active)} onClick={() => goTo(cr.rel)} disabled={active}>
                      {cr.title}
                    </button>
                  </span>
                );
              })}
            </nav>
          )}
          {view !== "calendar" && spaceTo && (
            <div className={styles.listBar}>
              <MonthPicker months={months} index={monthIndex} label={(m) => monthLabel(m.key, t)} onChange={setMonth} />
              {view !== "board" && (
                <>
                  <Checkbox className={styles.showDone} checked={showDone} onChange={setShowDone} title={withKey(t("header.showDoneTip"), "x")}>
                    {t("header.showDone")}
                  </Checkbox>
                  <Checkbox className={styles.showDone} checked={showPending} onChange={setShowPending} title={withKey(t("header.showPendingTip"), "p")}>
                    {t("header.showPending")}
                  </Checkbox>
                </>
              )}
              <Checkbox className={styles.showDone} checked={showAbort} onChange={setShowAbort} title={withKey(t("header.showAbortTip"), "w")}>
                {t("header.showAbort")}
              </Checkbox>
              <button
                type="button"
                className={`btn ${styles.addTask}`}
                onClick={() => openCreator()}
                disabled={!canAdd && !selected}
                title={withKey(selected ? t("header.newSubtaskOf", { name: selected.title || selected.id }) : t("header.newTask"), "a / n")}
              >
                <PlusIcon />
                <span className={styles.addTaskLabel}>{t(selected ? "header.newSubtask" : "header.newTask")}</span>
              </button>
            </div>
          )}
          {view !== "calendar" && content}
        </main>

        <button
          type="button"
          className={styles.toggle}
          tabIndex={-1}
          onClick={(e) => {
            e.currentTarget.blur();
            toggleDetailPane();
          }}
          title={withKey(t(detailOpen ? "header.hideDetails" : "header.showDetails"), modKey === "⌘" && "⌘⌥B")}
          aria-label={t(detailOpen ? "header.hideDetails" : "header.showDetails")}
        >
          {detailOpen ? <ChevronRightIcon /> : <ChevronLeftIcon />}
        </button>
        <aside className={styles.detail} data-open={detailOpen} onMouseDown={() => setPane("detail")} onFocus={() => setPane("detail")}>
          {scheduler && <Scheduler tasks={tasks} reloadKey={loads} loading={refreshing} focused={pane === "detail"} keysRef={schedulerKeys} onOpen={openScheduled} onStatus={markScheduled} calendarOpen={calendarOpen} onToggleCalendar={toggleCalendar} goTo={askedDay} onDate={tellSchedulerDay} onCommand={() => setCommand("")} chosenEvent={chosenEvent} onEvent={setChosenEvent} onHoverEvent={setHoveredEvent} onHoverTask={hoverScheduled} onChosenTask={chooseScheduled} isSelected={(entry) => chosenKeys.has(keyOf(entry, entry.rel))} onUnselect={unselectAll} />}
          {!scheduler && spaceTo && (
            <TaskPanel
              task={selected}
              loading={loading}
              focused={pane === "detail"}
              focusKey={focusing?.key}
              focusArea={focusing?.area}
              onFocused={() => setFocusing(null)}
              onSave={saveText}
              onOpenFolder={openFolder}
              canCode={canCode(selected?.space)}
              onCode={openTaskCode}
              onDelete={setConfirm}
              onPreview={(file) => selected && setPreview({ ...file, space: selected.space })}
              onDeleteFile={(file) => deleteFile(attachments, fileList, file, setFileRel)}
              attachments={attachments}
              selectedFile={selectedFile?.rel}
              promptOpen={promptOpen}
              onTogglePrompt={() => showPrompt(!promptOpen)}
              section={detailSection}
              onSection={selectSection}
              onSavePrompt={(task, text, auto) => savePrompt(attachments, task, text, auto)}
              run={selectedRun}
              noRunner={noRunner}
              onRun={openRun}
              promptFiles={selected ? promptFiles[selected.key] : undefined}
              onPromptFiles={(list) => selected && putPromptFiles(selected.key, list)}
              after={runAfter}
              onAfter={setRunAfter}
              selectedRun={pickedRun}
              afterCursor={checkAt}
              submitRef={promptSubmit}
              onForgetRun={forgetRecord}
            />
          )}
        </aside>
      </div>

      <footer className={styles.statusBar}>
        {command !== null ? (
          <CommandLine
            value={command}
            onChange={setCommand}
            onCancel={() => setCommand(null)}
            onRun={() => {
              setCommand(null);
              runCommand(command);
            }}
          />
        ) : (
          <>
            <span>
              {t("status.todo")} {c.todo}
            </span>
            <span>
              {t("status.done")} {c.done}
            </span>
            <span>
              {t("status.pending")} {c.pending}
            </span>
            <span>
              {t("status.aborted")} {c.aborted ?? 0}
            </span>
            <span className={`mono ${styles.path}`} title={data.absDir}>
              {data.shownDir || data.absDir}
            </span>
            {syncServer && (
              <span className={`mono ${styles.server}`} title={syncTitle(polling, t) || syncServer}>
                {/* a click opens the server's web UI, in this tab */}
                {syncServerUrl ? <a href={syncServerUrl} data-url>{syncServer}</a> : syncServer}
                {/* the dot: a click opens the dialog that stops and starts pushing and polling */}
                {(polling?.on || polling?.pushing) && (
                  <button type="button" className={styles.syncDot} aria-label={syncTitle(polling, t)} onClick={() => setSyncOpen(true)}>
                    <span className="machine-dot" data-state={syncState(polling)} />
                  </button>
                )}
              </span>
            )}
            {/* the machine this browser is on, once found (see @utils/here): a click opens its own web UI, in this tab */}
            {here && (
              <span className={`mono ${styles.server}`} title={t("status.here", { name: here })}>
                {getHereUrl() ? <a href={getHereUrl()}>{here}</a> : here}
                <span className="machine-dot" data-online="true" aria-label={t("status.here", { name: here })} />
              </span>
            )}
          </>
        )}
      </footer>

      <ConfigEditorModal
        isOpen={configOpen}
        onClose={() => setConfigOpen(false)}
        onSaved={(d, keep) => {
          if (!keep) setConfigOpen(false);
          setSpaces(d);
          showToast(t("config.saved"));
        }}
      />

      {/* Before the edit dialogs, which stack in front of it: one opened from the preview leaves it
          open, so saving (or cancelling) is back on the preview. */}
      <SpacePreviewModal entry={spacePeekEntry} onClose={() => setSpacePeek(null)} onEdit={() => editSpace(spacePeekEntry)} />

      <WorkEditModal
        work={editingWork}
        onClose={() => setEditingWork(null)}
        onSaved={(d, newName, keep) => {
          const oldName = editingWork.work;
          // kept open (cmd/ctrl+s): the dialog is of the work as saved, so the next save finds it under its new name
          setEditingWork((keep && d.works.find((item) => item.work === newName)) || null);
          setSpaces(d);
          if (spacePeek) setSpacePeek(api.spacePath(editingWork.origin, newName)); // the preview under it follows the rename
          // Follow the rename when the space on the right is this work or one of its repositories.
          if (newName !== oldName && work === oldName)
            navigate(
              { pathname: api.spacePath(editingWork.origin || origin, newName, repository), search: searchParams.toString() },
              { replace: true },
            );
          showToast(t("work.saved"));
        }}
      />

      <WorkEditModal
        origin={editingOrigin}
        onClose={() => setEditingOrigin(null)}
        onSaved={(d, newName, keep) => {
          const oldName = editingOrigin.origin;
          const g = keep && d.origins.find((item) => item.origin === newName);
          setEditingOrigin(g ? { origin: g.origin, description: g.description, income: g.income, color: g.color } : null);
          setSpaces(d);
          if (spacePeek) setSpacePeek(api.originPath(newName));
          // Follow the rename when the origin is the one on the right.
          if (newName !== oldName && origin === oldName)
            navigate(work ? api.spacePath(newName, work, repository) : api.originPath(newName), { replace: true });
          showToast(t("origin.saved"));
        }}
      />

      <AddSpaceModal
        add={adding}
        origins={origins}
        works={works}
        onClose={() => setAdding(null)}
        onSaved={(d, added) => {
          setAdding(null);
          setSpaces(d);
          // Open what was added on the right.
          const to =
            added.type === "origin"
              ? api.originPath(added.name)
              : added.type === "work"
                ? api.spacePath(added.origin, added.name)
                : api.spacePath(d.works.find((item) => item.work === added.work)?.origin || "", added.work, added.name);
          selectSpace(to);
          showToast(t(`${added.type}.added`));
        }}
      />

      <RepositoryEditModal
        repository={editingRepository}
        onClose={() => setEditingRepository(null)}
        onSaved={(d, newName, keep) => {
          const { work: inWork, name } = editingRepository;
          const p = keep && d.works.find((item) => item.work === inWork)?.repositories.find((item) => item.name === newName);
          setEditingRepository(p ? { work: inWork, name: p.name, description: p.description, paths: p.paths } : null);
          setSpaces(d);
          // Follow a rename when the repository is the one on the right.
          const inOrigin = (works || []).find((item) => item.work === inWork)?.origin || "";
          if (spacePeek) setSpacePeek(api.spacePath(inOrigin, inWork, newName));
          if (spaceTo === api.spacePath(inOrigin, inWork, name))
            navigate({ pathname: api.spacePath(inOrigin, inWork, newName), search: searchParams.toString() }, { replace: true });
          showToast(t("repository.saved"));
        }}
      />

      <IncomeAnalysisModal isOpen={analysisOpen} works={works} origins={origins} onClose={() => setAnalysisOpen(false)} />

      <HelpModal isOpen={help} onClose={() => setHelp(false)} />

      {/* the task dialog: a new task, or the one opened with space or a double click */}
      <TaskEditorModal
        isOpen={!!creating || !!peekTask}
        task={creating ? null : peekTask}
        space={creating?.space}
        parent={creating?.parent}
        initialFiles={creating?.files}
        initialText={creating?.text}
        spaces={addSpaces}
        onSpaceChange={(sp) => setCreating((c) => c && { ...c, space: sp, dir: "" })}
        saving={saving}
        keysRef={editorKeys}
        prompt={peekAttachments.prompt}
        lastPrompt={lastPromptOf(peekAttachments, ai.runFor(peekTask))}
        promptDefault={peekPromptOpen}
        onPromptOpen={setPeekPromptOpen}
        files={creating ? [] : peekFiles}
        uploading={peekAttachments.uploading}
        onAddFiles={peekAttachments.add}
        promptFiles={peekTask ? promptFiles[peekTask.key] : undefined}
        onPromptFiles={(list) => peekTask && putPromptFiles(peekTask.key, list)}
        selectedRel={peekFile?.rel}
        onSelectRel={setPeekFileRel}
        run={ai.runFor(peekTask)}
        noRunner={noRunnerOf(creating ? creating.space : peekTask?.space)}
        onRun={openRun}
        onCancel={() => (creating ? setCreating(null) : closePeek())}
        onSave={(v) => (creating ? saveEditor(v) : saveEdited(peekTask, v))}
        onExecute={executeOnly}
        onPreview={(file) => setPreview({ ...file, space: (creating || peekTask)?.space })}
        onOpenFile={(file) => openFile(file, peek)}
        onOpenFolder={openFolder}
        canCode={canCode(peekTask?.space)}
        onCode={openTaskCode}
        onDelete={setConfirm}
        onDeleteFile={(file) => deleteFile(peekAttachments, peekFiles, file, setPeekFileRel)}
      />

      {/* the run of Claude Code on a task, opened by the run button beside its prompt */}
      <RunModal
        task={runTask}
        run={starting || pickRun ? null : ai.runFor(runTask)}
        runs={ai.runs}
        saved={savedRuns}
        folder={runFolder}
        file={runFile}
        onPreview={setRunFile}
        onClose={closeRun}
        onStop={ai.stop}
        onAnswer={ai.answer}
        onContinue={ai.goOn}
      />

      {/* which machine a task runs on, asked by the run button when two sync its folder */}
      <RunOnModal machines={pickRun ? pickRun.machines : null} index={pickRun?.index} onIndex={(index) => setPickRun((p) => p && { ...p, index })} onMove={movePick} onPick={confirmPick} onClose={cancelPick} />

      {/* the machines, what runs on them (every run, on a task or not), and a prompt to run on them */}
      <MachinesModal
        isOpen={machinesOpen}
        paused={!!preview}
        runs={ai.runs}
        commands={ai.commands}
        onRun={ai.startOn}
        onUpload={ai.upload}
        onStop={ai.stop}
        onAnswer={ai.answer}
        onContinue={ai.goOn}
        onForget={reload}
        onPreview={setPreview}
        onClose={() => {
          setMachinesOpen(false);
          closeMachineRun();
        }}
      />
      {/* a run on no task (the new task dialog's Execute), in a dialog of its own */}
      <RunModal
        task={machineRunTask}
        run={machineRun}
        saved={[]}
        folder={null}
        file={machineRunFile}
        selectedPrompt={null}
        onPrompts={() => {}}
        onPreview={setMachineRunFile}
        onClose={closeMachineRun}
        onStop={ai.stop}
        onAnswer={ai.answer}
      />

      {/* after the task preview, so it stacks in front of it */}
      <FilePreviewModal
        space={preview?.space}
        file={preview}
        editing={previewEditing}
        onEdit={() => setPreviewEditing(true)}
        onEndEdit={() => setPreviewEditing(false)}
        onSaved={() => setLoads((n) => n + 1)}
        onDelete={deletePreviewFile}
        onClose={closePreview}
      />

      <SyncModal
        isOpen={syncOpen}
        onClose={() => setSyncOpen(false)}
        server={syncServer}
        polling={polling}
        lastPull={pollingTitle(polling, t)}
        onChange={setPolling}
      />
      <ConfirmModal
        isOpen={!!removingFile}
        title={t(removingFile?.record ? "ai.forgetTitle" : removingFile?.file.isDir ? "attach.deleteFolderTitle" : "attach.deleteTitle")}
        message={!removingFile ? "" : removingFile.record ? t("ai.forgetConfirm", { when: formatDateTime(removingFile.record.startedAt) }) : t(removingFile.file.isDir ? "attach.deleteFolderConfirm" : "attach.deleteConfirm", { name: removingFile.file.name })}
        onCancel={() => setRemovingFile(null)}
        onConfirm={confirmDeleteFile}
      />

      <ConfirmModal
        isOpen={!!confirm}
        title={t("delete.title")}
        message={confirm ? t("delete.message", { name: confirm.title || confirm.id }) : ""}
        busy={deleting}
        onCancel={() => setConfirm(null)}
        onConfirm={confirmDelete}
      />

      <ConfirmModal
        isOpen={!!removing}
        title={t(removing?.origin ? "origin.delete" : removing?.repository ? "repository.delete" : "work.delete")}
        message={
          removing
            ? t(
                removing.origin
                  ? "origin.deleteMessage"
                  : removing.repository
                    ? "repository.deleteMessage"
                    : "work.deleteMessage",
                {
                  name: removing.origin || removing.repository || removing.work,
                },
              )
            : ""
        }
        typeToConfirm={removing?.origin}
        busy={deleting}
        onCancel={() => setRemoving(null)}
        onConfirm={confirmRemove}
      />
    </div>
  );
}

// Vim-style command line in the status bar: enter runs, esc (or backspace on empty) leaves.
function CommandLine({ value, onChange, onCancel, onRun }) {
  const { t } = useTranslation();
  return (
    <span className={`mono ${styles.command}`}>
      :
      <input
        className={styles.commandInput}
        value={value}
        autoFocus
        onChange={(e) => onChange(e.target.value)}
        onBlur={onCancel}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return; // an input method's own keys (its enter takes what it wrote)
          if (e.key === "Enter") {
            e.preventDefault();
            onRun();
          } else if (e.key === "Escape" || (e.key === "Backspace" && !value)) {
            e.preventDefault();
            onCancel();
          }
        }}
        aria-label={t("home.command")}
      />
    </span>
  );
}
