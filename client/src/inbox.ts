import { own, register } from "./i18n.ts";
import { glpiHeaders } from "./http.ts";
import type { SoundKind } from "./sound.ts";
export type { SoundKind };
/**
 * The notification inbox ("bell"): data from GLPI (ajax/inbox.php), grouping and texts.
 * Queues, events and preferences follow the Notifier+ plugin.
 */

export type Queue = "new" | "mine" | "team" | "observed" | "requested" | "other" | "resolved" | "closed";
export type Tab = "all" | Queue | "ended";
export type ActorRole = "observer" | "requester";
export type AlertLevel = "all" | "important" | "urgent";

export interface InboxItem {
  /** 0 for unassigned tickets offered to technicians (no row yet). */
  id: number;
  /** "Ticket:5" */
  key: string;
  event: string;
  channel: string;
  /** `count`, `actors`: notifications folded into this one since it was last read; `message`: custom plugin summary. */
  detail: { fields?: string[]; status?: number; in?: string; role?: string; reason?: string; count?: number; actors?: number[]; message?: string; loser?: number } | null;
  is_read: boolean;
  actor: number;
  /** "YYYY-MM-DD HH:MM:SS", in GLPI's timezone (shown as is). */
  date: string;
  /** The same instant, Unix seconds: ages, periods and order come from it. */
  ts: number;
  queue: Queue;
  /** Observer / requester roles held by the user (directly or via a group) on this item. */
  roles?: ActorRole[];
}

export interface InboxObject {
  type: string;
  id: number;
  title: string;
  url: string;
  status: number;
  status_label?: string;
  priority?: number;
  can_assign?: boolean;
  priority_label?: string;
  entity?: string;
  type_label?: string;
  requesters?: string[];
}

export interface Preferences {
  [k: string]: boolean | string;
  update_message_style: "priority" | "combined" | "multiple";
  resolved_closed_style: "separate" | "ended";
}

export interface InboxList {
  enabled: true;
  items: InboxItem[];
  objects: Record<string, InboxObject>;
  users: Record<string, string>;
  /** Per tab; a tab GLPI did not count has none. */
  counts: Partial<Record<Tab, number>>;
  preferences: Preferences;
  can_see_others: boolean;
  /** "helpdesk" for self-service users: one "All" tab. */
  interface?: "central" | "helpdesk";
}

export interface Group {
  key: string;
  object: InboxObject;
  /** Newest first. */
  events: [InboxItem, ...InboxItem[]];
  unread: boolean;
  queue: Queue;
  date: string;
  ts: number;
}


export const LABELS = register("inbox", {
  fr: {
    title: "Notifications",
    tabs: { all: "Tous", new: "Nouveaux", mine: "Mes tickets", team: "Équipe", observed: "Observés", requested: "Demandés", other: "Autres", resolved: "Résolus", closed: "Clos", ended: "Terminés" },
    tabHints: {
      all: "Toutes les notifications actives (et terminées si affichées)",
      new: "Nouveaux tickets non encore attribués",
      mine: "Éléments qui vous sont attribués directement",
      team: "Éléments attribués à un de vos groupes",
      observed: "Éléments où vous (ou votre groupe) êtes observateur",
      requested: "Éléments où vous (ou votre groupe) êtes demandeur",
      other: "Activité des autres éléments visibles dans vos entités",
      resolved: "Éléments résolus",
      closed: "Éléments clos",
      ended: "Éléments résolus et clos regroupés",
    },
    empty: "Aucune notification",
    markAll: "Tout marquer comme lu",
    markAllHint: "Marquer toutes les notifications comme lues",
    markTabHint: (tab: string) => `Marquer les notifications de l'onglet « ${tab} » comme lues`,
    showRead: "Afficher les lues",
    viewAll: "Historique",
    viewAllHint: "Ouvrir la page complète des notifications avec filtres et historique",
    prefs: "Préférences",
    close: "Fermer",
    minimize: "Réduire",
    read: "Marquer comme lu",
    unread: "Marquer comme non lu",
    assume: "Prendre en charge",
    assumeHint: "Prendre en charge (vous attribuer ce ticket)",
    assumed: "Ticket pris en charge",
    assumeFailed: "Impossible de prendre en charge ce ticket",
    muteSound: "Couper le son des notifications",
    unmuteSound: "Réactiver le son des notifications",
    searchToggle: "Filtrer les notifications",
    searchPlaceholder: "Filtrer par n°, titre ou auteur…",
    clearSearch: "Effacer le filtre",
    noMatches: "Aucun résultat",
    open: "Ouvrir",
    showEvents: (n: number) => `Afficher le détail des ${n} événements`,
    hideEvents: (n: number) => `Masquer le détail des ${n} événements`,
    updates: (n: number) => `${n} mises à jour`,
    plural: {
      commented: (n: number) => `${n} nouveaux suivis`,
      followup_updated: (n: number) => `${n} suivis modifiés`,
      followup_deleted: (n: number) => `${n} suivis supprimés`,
      task_added: (n: number) => `${n} nouvelles tâches`,
      task_updated: (n: number) => `${n} tâches modifiées`,
      task_deleted: (n: number) => `${n} tâches supprimées`,
      document_added: (n: number) => `${n} nouveaux documents`,
    } as Record<string, (n: number) => string>,
    glpi: "GLPI",
    colon: " : ",
    ago: { now: "à l'instant", m: (n: number) => `il y a ${n} min`, h: (n: number) => `il y a ${n} h`, d: (n: number) => `il y a ${n} j` },
    events: {
      created: "Nouvel élément vous concernant",
      created_new: "Nouveau ticket non attribué",
      assigned: "Vous avez été attribué",
      assigned_group: "Votre groupe a été attribué",
      commented: "Nouveau suivi",
      task_added: "Nouvelle tâche",
      solution: "Solution proposée",
      solution_refused: "Solution refusée",
      status_changed: "Statut modifié",
      updated: "Élément mis à jour",
      validation_asked: "Validation demandée",
      validation_accepted: "Validation acceptée",
      validation_refused: "Validation refusée",
      transferred: "Transféré dans votre entité",
      mentioned: "Vous avez été mentionné",
      ttr_soon: "Échéance de résolution proche",
      ttr_late: "Échéance de résolution dépassée",
      actor_added_requester: "Vous avez été ajouté comme demandeur",
      actor_added_observer: "Vous avez été ajouté comme observateur",
      actor_added_requester_group: "Votre groupe a été ajouté comme demandeur",
      actor_added_observer_group: "Votre groupe a été ajouté comme observateur",
      document_added: "Nouveau document",
      pending_added: "Mis en attente",
      pending_removed: "Attente levée",
      followup_updated: "Suivi modifié",
      followup_deleted: "Suivi supprimé",
      task_updated: "Tâche modifiée",
      task_deleted: "Tâche supprimée",
      planning_recall: "Rappel de planning",
      validation_reminder: "Validation toujours en attente",
      sla_tribunal: "Désigné(e) par le Tribunal du SLA",
    },
    mentionIn: {
      description: "dans la description",
      followup: "dans un suivi",
      task: "dans une tâche",
      solution: "dans une solution",
      validation: "dans une validation",
    },
    fields: {
      itilcategories_id: "Catégorie modifiée",
      priority: "Priorité modifiée",
      content: "Description mise à jour",
      name: "Titre modifié",
      type: "Type modifié",
      time_to_resolve: "Échéance modifiée",
      plan_start_date: "Planning modifié",
      multiple: "Modifications multiples",
    },
    columns: ["Élément", "N°", "Date", "Statut", "Priorité", "Entité", "Demandeur", "Type", "Utilisateur", "Événement", "Détail", "Actions"],
    allStatuses: "Tous les statuts",
    statusFilter: "Filtrer par statut",
    allPriorities: "Toutes les priorités",
    priorityFilter: "Filtrer par priorité",
    allEntities: "Toutes les entités",
    entityFilter: "Filtrer par entité",
    selectAll: "Tout sélectionner",
    selectRow: (id: number) => `Sélectionner #${id}`,
    markSelected: (n: number) => `Marquer la sélection (${n})`,
    periodFilter: "Filtrer par période",
    periods: { "": "Toutes les périodes", today: "Aujourd'hui", week: "7 derniers jours", month: "30 derniers jours" } as Record<string, string>,
    p: {
      receive: "Recevoir",
      receiveHelp: "« Me concernant » couvre les éléments où vous êtes attribué, observateur ou demandeur directement ; « Mes groupes » couvre ceux via un de vos groupes.",
      direct: "Me concernant",
      group: "Mes groupes",
      groupAssigned: "Suivre les éléments de mes groupes même après attribution à un technicien",
      groupAssignedHelp: "Décoché, les membres du groupe ne sont prévenus que jusqu'à ce qu'un technicien prenne le ticket en charge.",
      types: { ticket: "Tickets", change: "Changements", problem: "Problèmes", projecttask: "Tâches de projet" } as Record<string, string>,
      others: "Activité des tickets, changements et problèmes que je peux voir (onglet Autres)",
      mentions: "Quand on me mentionne (@)",
      edits: "Suivis et tâches modifiés ou supprimés",
      shared: "Lecture partagée",
      sharedHelp: "Ce que vous lisez est marqué comme lu pour les autres techniciens en lecture partagée, et inversement (là où l'entité laisse le choix).",
      sound: "Son",
      alertLevel: "Seuil d'alerte (son et bureau)",
      alertLevelHelp: "Toutes les notifications restent dans la cloche ; seul le déclenchement du son et des notifications du bureau est filtré.",
      alertLevels: {
        all: "Toutes les files activées",
        important: "Important uniquement (mes tickets, mentions, validations, SLA, priorité ≥ Haute)",
        urgent: "Urgent uniquement (mentions, SLA, priorité ≥ Très haute)",
      } as Record<string, string>,
      soundTest: "Tester",
      soundTestHint: "Jouer le son de notification",
      soundVolume: "Volume",
      soundDistinct: "Sons distincts pour les mentions (@) et urgences / SLA",
      desktop: "Notifications du bureau quand GLPI est en arrière-plan (ce navigateur)",
      tabBadge: "Compteur dans le titre et l'icône de l'onglet (ce navigateur)",
      soundQueues: { sound_new: "Nouveaux", sound_mine: "Mes tickets", sound_team: "Équipe", sound_observed: "Observés", sound_requested: "Demandés", sound_other: "Autres", sound_ended: "Résolus / clos" } as Record<string, string>,
      style: "Regroupement sur un même élément",
      styleHelp: "Choisit comment résumer plusieurs événements ou modifications de champs sur un même ticket.",
      stylePreview: "Aperçu",
      stylePreviewTitle: "Accès VPN impossible",
      styles: {
        priority: "Événement le plus important (ex. « Nouveau suivi »)",
        combined: "Combiner les événements (ex. « Nouveau suivi + Priorité modifiée »)",
        multiple: "Compteur simple (ex. « 3 mises à jour »)",
      } as Record<string, string>,
      showResolved: "Afficher les résolus",
      showClosed: "Afficher les clos",
      ended: "Résolus et clos",
      endedHelp: "Choisit si les éléments résolus et clos apparaissent dans des onglets distincts ou regroupés dans « Terminés ».",
      endedStyles: { separate: "Onglets séparés", ended: "Un onglet « Terminés »" } as Record<string, string>,
      sla: "Échéance de résolution de mes tickets",
      slaChoices: { "0": "Ne pas prévenir", "30": "Prévenir 30 min avant", "60": "Prévenir 1 h avant", "240": "Prévenir 4 h avant" } as Record<string, string>,
      save: "Enregistrer",
      cancel: "Annuler",
    },
  },
  en: {
    title: "Notifications",
    tabs: { all: "All", new: "New", mine: "Mine", team: "Team", observed: "Observed", requested: "Requested", other: "Others", resolved: "Resolved", closed: "Closed", ended: "Ended" },
    tabHints: {
      all: "All active notifications (and ended ones if shown)",
      new: "New unassigned tickets",
      mine: "Items assigned directly to you",
      team: "Items assigned to one of your groups",
      observed: "Items where you (or your group) are an observer",
      requested: "Items where you (or your group) are a requester",
      other: "Activity on other items visible in your entities",
      resolved: "Resolved items",
      closed: "Closed items",
      ended: "Resolved and closed items combined",
    },
    empty: "No notifications",
    markAll: "Mark all as read",
    markAllHint: "Mark all notifications as read",
    markTabHint: (tab: string) => `Mark notifications in "${tab}" as read`,
    showRead: "Show read",
    viewAll: "Full history",
    viewAllHint: "Open the full notifications page with filters and history",
    prefs: "Preferences",
    close: "Close",
    minimize: "Minimize",
    read: "Mark as read",
    unread: "Mark as unread",
    assume: "Assume",
    assumeHint: "Assume (assign this ticket to yourself)",
    assumed: "Ticket assumed",
    assumeFailed: "Could not assume this ticket",
    muteSound: "Mute notification sound",
    unmuteSound: "Unmute notification sound",
    searchToggle: "Filter notifications",
    searchPlaceholder: "Filter by #, title or author…",
    clearSearch: "Clear filter",
    noMatches: "No matching notifications",
    open: "Open",
    showEvents: (n: number) => `Show details of ${n} events`,
    hideEvents: (n: number) => `Hide details of ${n} events`,
    updates: (n: number) => `${n} updates`,
    plural: {
      commented: (n: number) => `${n} new followups`,
      followup_updated: (n: number) => `${n} followups edited`,
      followup_deleted: (n: number) => `${n} followups deleted`,
      task_added: (n: number) => `${n} new tasks`,
      task_updated: (n: number) => `${n} tasks edited`,
      task_deleted: (n: number) => `${n} tasks deleted`,
      document_added: (n: number) => `${n} new documents`,
    } as Record<string, (n: number) => string>,
    glpi: "GLPI",
    colon: ": ",
    ago: { now: "just now", m: (n: number) => `${n} min ago`, h: (n: number) => `${n} h ago`, d: (n: number) => `${n} d ago` },
    events: {
      created: "New item concerning you",
      created_new: "New unassigned ticket",
      assigned: "You have been assigned",
      assigned_group: "Your group has been assigned",
      commented: "New followup",
      task_added: "New task",
      solution: "Solution proposed",
      solution_refused: "Solution refused",
      status_changed: "Status changed",
      updated: "Item updated",
      validation_asked: "Approval requested",
      validation_accepted: "Approval accepted",
      validation_refused: "Approval refused",
      transferred: "Transferred to your entity",
      mentioned: "You were mentioned",
      ttr_soon: "Time to resolve soon",
      ttr_late: "Time to resolve passed",
      actor_added_requester: "You were added as a requester",
      actor_added_observer: "You were added as an observer",
      actor_added_requester_group: "Your group was added as a requester",
      actor_added_observer_group: "Your group was added as an observer",
      document_added: "New document",
      pending_added: "Put on hold",
      pending_removed: "No longer on hold",
      followup_updated: "Followup edited",
      followup_deleted: "Followup deleted",
      task_updated: "Task edited",
      task_deleted: "Task deleted",
      planning_recall: "Planning reminder",
      validation_reminder: "Approval still waiting",
      sla_tribunal: "Sentenced by the SLA Tribunal",
    },
    mentionIn: {
      description: "in the description",
      followup: "in a followup",
      task: "in a task",
      solution: "in a solution",
      validation: "in an approval",
    },
    fields: {
      itilcategories_id: "Category changed",
      priority: "Priority changed",
      content: "Description updated",
      name: "Title changed",
      type: "Type changed",
      time_to_resolve: "Due date changed",
      plan_start_date: "Planning changed",
      multiple: "Multiple changes",
    },
    columns: ["Item", "No.", "Date", "Status", "Priority", "Entity", "Requester", "Type", "User", "Event", "Detail", "Actions"],
    allStatuses: "All statuses",
    statusFilter: "Filter by status",
    allPriorities: "All priorities",
    priorityFilter: "Filter by priority",
    allEntities: "All entities",
    entityFilter: "Filter by entity",
    selectAll: "Select all",
    selectRow: (id: number) => `Select #${id}`,
    markSelected: (n: number) => `Mark selected read (${n})`,
    periodFilter: "Filter by period",
    periods: { "": "All periods", today: "Today", week: "Last 7 days", month: "Last 30 days" } as Record<string, string>,
    p: {
      receive: "Receive",
      receiveHelp: "\"Concerning me\" covers items where you are assigned, observer, or requester directly; \"My groups\" covers those via one of your groups.",
      direct: "Concerning me",
      group: "My groups",
      groupAssigned: "Follow group items even after a technician is assigned",
      groupAssignedHelp: "When unchecked, group members are only notified until an individual technician takes the ticket.",
      types: { ticket: "Tickets", change: "Changes", problem: "Problems", projecttask: "Project tasks" } as Record<string, string>,
      others: "Activity on tickets, changes and problems I can see (Others tab)",
      mentions: "When I am mentioned (@)",
      edits: "Followups and tasks edited or deleted",
      shared: "Shared reading",
      sharedHelp: "What you read is marked as read for other technicians using shared reading, and vice versa (where the entity leaves the choice).",
      sound: "Sound",
      alertLevel: "Alert threshold (sound & desktop)",
      alertLevelHelp: "Every notification still appears in the bell; only sound and desktop alerts are filtered.",
      alertLevels: {
        all: "All enabled queues",
        important: "Important only (assigned to me, mentions, approvals, SLA, priority ≥ High)",
        urgent: "Urgent only (mentions, SLA, priority ≥ Very high)",
      } as Record<string, string>,
      soundTest: "Test sound",
      soundTestHint: "Play the notification sound",
      soundVolume: "Volume",
      soundDistinct: "Distinct tones for mentions (@) and urgent / SLA alerts",
      desktop: "Desktop notifications while GLPI is in the background (this browser)",
      tabBadge: "Unread count in browser tab title and icon (this browser)",
      soundQueues: { sound_new: "New", sound_mine: "Mine", sound_team: "Team", sound_observed: "Observed", sound_requested: "Requested", sound_other: "Others", sound_ended: "Resolved / closed" } as Record<string, string>,
      style: "Grouping on the same item",
      styleHelp: "Controls how multiple events or field edits on the same ticket are summarized.",
      stylePreview: "Preview",
      stylePreviewTitle: "Cannot connect to VPN",
      styles: {
        priority: "Most important event (e.g. \"New followup\")",
        combined: "Combine events (e.g. \"New followup + Priority changed\")",
        multiple: "Simple count (e.g. \"3 updates\")",
      } as Record<string, string>,
      showResolved: "Show resolved",
      showClosed: "Show closed",
      ended: "Resolved and closed",
      endedHelp: "Controls whether resolved and closed items appear in separate tabs or grouped into one \"Ended\" tab.",
      endedStyles: { separate: "Separate tabs", ended: "One \"Ended\" tab" } as Record<string, string>,
      sla: "Time to resolve of my tickets",
      slaChoices: { "0": "Do not warn", "30": "Warn 30 min before", "60": "Warn 1 h before", "240": "Warn 4 h before" } as Record<string, string>,
      save: "Save",
      cancel: "Cancel",
    },
  },
});

export type Labels = (typeof LABELS)["en"];

export function labelsFor(lang: string): Labels {
  return lang.slice(0, 2).toLowerCase() === "fr" ? LABELS.fr : LABELS.en;
}

/** Tabs shown, per preferences and rights. Self-service users have one. */
export function tabs(prefs: Preferences, canSeeOthers: boolean, iface: "central" | "helpdesk" = "central"): Tab[] {
  if (iface === "helpdesk") return ["all"];
  const out: Tab[] = ["all", "new", "mine", "team", "observed", "requested"];
  if (canSeeOthers) out.push("other");
  const resolved = !!prefs.show_resolved;
  const closed = !!prefs.show_closed;
  if (prefs.resolved_closed_style === "ended") {
    if (resolved || closed) out.push("ended");
  } else {
    if (resolved) out.push("resolved");
    if (closed) out.push("closed");
  }
  return out;
}

export function inTab(queue: Queue, tab: Tab, roles?: ReadonlyArray<ActorRole>): boolean {
  if (tab === "all") return true;
  if (tab === "ended") return queue === "resolved" || queue === "closed";
  if (tab === "observed") return queue === "observed" || (!!roles?.includes("observer") && queue !== "resolved" && queue !== "closed");
  if (tab === "requested") return queue === "requested" || (!!roles?.includes("requester") && queue !== "resolved" && queue !== "closed");
  return queue === tab;
}

/** Most important first: what the bell says when an item has several events. */
const IMPORTANCE = [
  "ttr_late", "solution_refused", "validation_asked", "validation_reminder", "ttr_soon", "planning_recall", "mentioned", "assigned",
  "actor_added", "transferred", "created", "solution", "validation_done", "pending_added", "pending_removed", "commented", "task_added",
  "document_added", "status_changed", "followup_updated", "task_updated", "followup_deleted", "task_deleted", "updated",
];

/** Field changes, most important first (Notifier+ "priority" style). */
const FIELD_ORDER = ["itilcategories_id", "priority", "urgency", "impact", "content", "name", "type", "time_to_resolve", "plan_start_date", "plan_end_date"];

function fieldText(field: string, t: Labels): string {
  if (field === "urgency" || field === "impact") return t.fields.priority;
  if (field === "plan_end_date") return t.fields.plan_start_date;
  return own(t.fields, field) ?? t.events.updated;
}

/** One event as a sentence: "Priority changed", "Approval refused". */
export function eventText(it: InboxItem, style: Preferences["update_message_style"], t: Labels): string {
  switch (it.event) {
    case "created":
      return it.channel === "broadcast" || it.channel === "seen" ? t.events.created_new : t.events.created;
    case "assigned":
      return it.channel === "group" ? t.events.assigned_group : t.events.assigned;
    case "validation_done":
      return it.detail?.status === 4 ? t.events.validation_refused : t.events.validation_accepted;
    case "actor_added": {
      const role = it.detail?.role === "requester" ? "requester" : "observer";
      if (it.channel === "group") return role === "requester" ? t.events.actor_added_requester_group : t.events.actor_added_observer_group;
      return role === "requester" ? t.events.actor_added_requester : t.events.actor_added_observer;
    }
    case "pending_added": {
      const reason = typeof it.detail?.reason === "string" ? it.detail.reason : "";
      return reason ? `${t.events.pending_added}${t.colon}${reason}` : t.events.pending_added;
    }
    case "mentioned": {
      const where = own(t.mentionIn, String(it.detail?.in ?? ""));
      return where ? `${t.events.mentioned} ${where}` : t.events.mentioned;
    }
    case "updated": {
      const fields = it.detail?.fields ?? [];
      const texts = [...new Set([...fields].sort((a, b) => rank(FIELD_ORDER, a) - rank(FIELD_ORDER, b)).map((f) => fieldText(f, t)))];
      const [first] = texts;
      if (first === undefined) return t.events.updated;
      if (texts.length === 1 || style === "priority") return first;
      return style === "combined" ? texts.join(" + ") : t.fields.multiple;
    }
    default: {
      const n = Number(it.detail?.count ?? 1);
      const plural = own(t.plural, it.event);
      if (n > 1 && plural) return plural(n);
      const custom = typeof it.detail?.message === "string" ? it.detail.message.trim() : "";
      return own(t.events, it.event) ?? (custom || t.events.updated);
    }
  }
}

function rank(order: string[], v: string): number {
  const i = order.indexOf(v);
  return i < 0 ? order.length : i;
}

/** What a group says: one event, or several per the "several changes" style. */
export function groupText(g: Group, style: Preferences["update_message_style"], t: Labels): string {
  const unread = g.events.filter((e) => !e.is_read);
  const events = unread.length ? unread : g.events;
  const [only] = events;
  if (only && events.length === 1) return eventText(only, style, t);
  if (style === "multiple") return t.updates(events.length);
  const sorted = [...events].sort((a, b) => rank(IMPORTANCE, a.event) - rank(IMPORTANCE, b.event));
  const texts = [...new Set(sorted.map((e) => eventText(e, style, t)))];
  return style === "combined" ? texts.join(" + ") : (texts[0] ?? t.events.updated);
}

/** Items of the list, grouped per object, newest first. */
export function groups(list: InboxList, tab: Tab, withRead = false): Group[] {
  const by = new Map<string, Group>();
  for (const it of list.items) {
    const object = list.objects[it.key];
    if (!object || !inTab(it.queue, tab, it.roles) || (!withRead && it.is_read)) continue;
    const g = by.get(it.key);
    if (!g) {
      by.set(it.key, { key: it.key, object, events: [it], unread: !it.is_read, queue: it.queue, date: it.date, ts: it.ts });
      continue;
    }
    g.events.push(it);
    g.unread ||= !it.is_read;
    if (it.ts > g.ts) Object.assign(g, { date: it.date, ts: it.ts });
  }
  const out = [...by.values()];
  for (const g of out) g.events.sort((a, b) => b.ts - a.ts);
  return out.sort((a, b) => b.ts - a.ts);
}

/** Unread items that were not unread before: they make the bell ring. */
export function arrivals(prev: InboxList | null, next: InboxList): InboxItem[] {
  if (!prev) return [];
  // The date too: a notification folded into an unread one keeps its row and event, and
  // only its date (and count) say something new came (InboxMerge).
  const id = (i: InboxItem) => `${i.key}|${i.id}|${i.event}|${i.ts}`;
  const known = new Set(prev.items.filter((i) => !i.is_read).map(id));
  return next.items.filter((i) => !i.is_read && !known.has(id(i)) && next.objects[i.key]);
}

/** Whether new arrivals should play the sound, per queue preferences. */
export function shouldRing(items: InboxItem[], prefs: Preferences): boolean {
  if (!prefs.sound_enabled) return false;
  return items.some((i) => !!prefs[i.queue === "resolved" || i.queue === "closed" ? "sound_ended" : `sound_${i.queue}`]);
}

/** Normalized alert threshold from user preferences (`all` by default). */
export function alertLevel(prefs: Preferences): AlertLevel {
  const v = prefs.alert_level;
  return v === "important" || v === "urgent" ? v : "all";
}

/** Whether a single arrival meets the user's sound/desktop alert threshold. */
export function matchesAlertLevel(it: InboxItem, objects: Record<string, InboxObject>, level: AlertLevel): boolean {
  if (level === "all") return true;
  const priority = objects[it.key]?.priority ?? 0;
  const isSla = it.event === "ttr_soon" || it.event === "ttr_late";
  const isMention = it.event === "mentioned";
  if (level === "urgent") {
    return isMention || isSla || priority >= 5;
  }
  return (
    isMention ||
    isSla ||
    it.event === "validation_asked" ||
    it.event === "validation_reminder" ||
    it.queue === "mine" ||
    priority >= 4
  );
}

/** Filters arrivals to those that should trigger sound / desktop alerts (bell still receives all). */
export function filterByAlertLevel(items: InboxItem[], objects: Record<string, InboxObject>, prefs: Preferences): InboxItem[] {
  const level = alertLevel(prefs);
  if (level === "all") return items;
  return items.filter((it) => matchesAlertLevel(it, objects, level));
}

/** Picks the chime tone for a batch of newly arrived notifications. */
export function soundKind(fresh: InboxItem[], objects: Record<string, InboxObject>): SoundKind {
  if (fresh.some((i) => i.event === "ttr_late" || i.event === "ttr_soon" || (objects[i.key]?.priority ?? 0) >= 5)) {
    return "urgent";
  }
  if (fresh.some((i) => i.event === "mentioned")) {
    return "mention";
  }
  return "default";
}

/** How long before `now` the instant `ts` (Unix seconds) was, whatever the timezones. */
export function timeAgo(ts: number, now: Date, t: Labels): string {
  const s = Math.max(0, now.getTime() / 1000 - ts);
  if (Number.isNaN(s) || s < 60) return t.ago.now;
  if (s < 3600) return t.ago.m(Math.floor(s / 60));
  if (s < 86400) return t.ago.h(Math.floor(s / 3600));
  return t.ago.d(Math.floor(s / 86400));
}

/** Who did it: every author of a folded notification ("Bob, Alice"), else its author. */
export function authors(list: InboxList, it: InboxItem, t: Labels): string {
  const ids = Array.isArray(it.detail?.actors) && it.detail.actors.length ? it.detail.actors : [it.actor];
  return ids.map((uid) => actorName(list, Number(uid), t)).join(", ");
}

export function actorName(list: InboxList, uid: number, t: Labels): string {
  return uid > 0 ? (list.users[String(uid)] ?? `#${uid}`) : t.glpi;
}

/** Case-insensitive quick filter matching #, title, entity, requesters, event summary, or authors. */
export function matchesQuery(list: InboxList, g: Group, query: string, t: Labels): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const o = g.object;
  const style = list.preferences.update_message_style;
  const parts = [
    `#${o.id}`,
    o.title,
    o.entity ?? "",
    ...(o.requesters ?? []),
    groupText(g, style, t),
    ...g.events.map((ev) => authors(list, ev, t)),
  ];
  return parts.some((p) => p.toLowerCase().includes(q));
}

const QUEUES: readonly Queue[] = ["new", "mine", "team", "observed", "requested", "other", "resolved", "closed"];
const isQueue = (v: unknown): v is Queue => QUEUES.some((q) => q === v);
const isActorRole = (v: unknown): v is ActorRole => v === "observer" || v === "requester";

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * A PHP associative array, its values parsed; invalid ones left out. json_encode() makes
 * it a JSON array when its keys are 0, 1... (`[]` when empty, `[""]` for the users of a
 * list whose only author is uid 0): the indexes are then the keys.
 */
function phpMap<V>(v: unknown, parse: (x: unknown) => V | null): Record<string, V> | null {
  if (!Array.isArray(v) && !isObject(v)) return null;
  const out: Array<[string, V]> = [];
  for (const [k, x] of Object.entries(v)) {
    const parsed = parse(x);
    if (parsed !== null) out.push([k, parsed]);
  }
  return Object.fromEntries(out);
}

const isString = (v: unknown): v is string => typeof v === "string";
const isNumber = (v: unknown): v is number => typeof v === "number";

function parseDetail(v: unknown): InboxItem["detail"] {
  if (!isObject(v)) return null;
  const d: NonNullable<InboxItem["detail"]> = {};
  if (Array.isArray(v.fields)) d.fields = v.fields.filter(isString);
  if (Array.isArray(v.actors)) d.actors = v.actors.filter(isNumber);
  if (isNumber(v.status)) d.status = v.status;
  if (isNumber(v.count)) d.count = v.count;
  if (isString(v.in)) d.in = v.in;
  if (isString(v.role)) d.role = v.role;
  if (isString(v.reason)) d.reason = v.reason;
  if (isString(v.message)) d.message = v.message;
  return d;
}

function parseItem(v: unknown): InboxItem | null {
  if (!isObject(v)) return null;
  const { id, key, event, channel, is_read, actor, date, ts, queue } = v;
  if (!isNumber(id) || !isString(key) || !isString(event) || !isString(channel) || typeof is_read !== "boolean") return null;
  if (!isNumber(actor) || !isString(date) || !isNumber(ts) || !isQueue(queue)) return null;
  const item: InboxItem = { id, key, event, channel, is_read, actor, date, ts, queue, detail: parseDetail(v.detail) };
  if (Array.isArray(v.roles)) {
    const roles = v.roles.filter(isActorRole);
    if (roles.length > 0) item.roles = roles;
  }
  return item;
}

function parseObject(v: unknown): InboxObject | null {
  if (!isObject(v)) return null;
  const { type, id, title, url, status } = v;
  if (!isString(type) || !isNumber(id) || !isString(title) || !isString(url) || !isNumber(status)) return null;
  const o: InboxObject = { type, id, title, url, status };
  if (isString(v.status_label)) o.status_label = v.status_label;
  if (isNumber(v.priority)) o.priority = v.priority;
  if (typeof v.can_assign === "boolean") o.can_assign = v.can_assign;
  if (isString(v.priority_label)) o.priority_label = v.priority_label;
  if (isString(v.entity)) o.entity = v.entity;
  if (isString(v.type_label)) o.type_label = v.type_label;
  if (Array.isArray(v.requesters)) o.requesters = v.requesters.filter(isString);
  return o;
}

function parsePreferences(v: unknown): Preferences | null {
  if (!isObject(v)) return null;
  const { update_message_style: style, resolved_closed_style: ended } = v;
  if (style !== "priority" && style !== "combined" && style !== "multiple") return null;
  if (ended !== "separate" && ended !== "ended") return null;
  const prefs: Preferences = { update_message_style: style, resolved_closed_style: ended };
  for (const [k, x] of Object.entries(v)) if (typeof x === "boolean" || typeof x === "string") prefs[k] ??= x;
  return prefs;
}

/**
 * What ajax/inbox.php answered, checked: null when the bell is off or the answer is not
 * a list; items and objects that are not what the bell draws are left out.
 */
export function parseList(data: unknown): InboxList | null {
  if (!isObject(data) || data.enabled !== true || !Array.isArray(data.items)) return null;
  const objects = phpMap(data.objects, parseObject);
  const users = phpMap(data.users, (x) => (isString(x) ? x : null));
  const counts = phpMap(data.counts, (x) => (isNumber(x) ? x : null));
  const preferences = parsePreferences(data.preferences);
  if (!objects || !users || !counts || !preferences) return null;
  const list: InboxList = {
    enabled: true,
    items: data.items.map(parseItem).filter((i): i is InboxItem => i !== null),
    objects,
    users,
    counts,
    preferences,
    can_see_others: data.can_see_others === true,
  };
  if (data.interface === "central" || data.interface === "helpdesk") list.interface = data.interface;
  return list;
}

/** Talks to the plugin endpoints (same origin, GLPI session cookie). */
export class InboxApi {
  private readonly root: string;
  private readonly fetchFn: typeof fetch;
  private readonly onCacheHeader: ((outcome: string) => void) | undefined;

  constructor(root: string, fetchFn: typeof fetch = (...a) => fetch(...a), onCacheHeader?: (outcome: string) => void) {
    this.root = `${root}/plugins/realtime/ajax`;
    this.fetchFn = fetchFn;
    this.onCacheHeader = onCacheHeader;
  }

  async list(opts: { read?: boolean; full?: boolean } = {}): Promise<InboxList | null> {
    const q = new URLSearchParams({ read: opts.read ? "1" : "0", full: opts.full ? "1" : "0" });
    return parseList(await this.json(`${this.root}/inbox.php?${q}`));
  }

  async act(body: Record<string, unknown>, opts: { read?: boolean; full?: boolean } = {}): Promise<InboxList | null> {
    const q = new URLSearchParams({ read: opts.read ? "1" : "0", full: opts.full ? "1" : "0" });
    return parseList(await this.json(`${this.root}/inbox.php?${q}`, body));
  }

  async savePreferences(prefs: Partial<Preferences>): Promise<{ preferences: Preferences } | null> {
    const data = await this.json(`${this.root}/preferences.php`, prefs);
    const preferences = isObject(data) ? parsePreferences(data.preferences) : null;
    return preferences ? { preferences } : null;
  }

  async assign(item: string): Promise<{ ok: boolean; message: string } | null> {
    const data = await this.json(`${this.root}/assign.php`, { item });
    return isObject(data) && typeof data.ok === "boolean" ? { ok: data.ok, message: typeof data.message === "string" ? data.message : "" } : null;
  }

  private async json(url: string, body?: unknown): Promise<unknown> {
    const init: RequestInit = { method: body === undefined ? "GET" : "POST", credentials: "same-origin", headers: glpiHeaders(globalThis.document, body !== undefined) };
    if (body !== undefined) init.body = JSON.stringify(body);
    let resp: Response;
    try {
      resp = await this.fetchFn(url, init);
    } catch {
      return null;
    }
    const cacheHeader = resp.headers?.get?.("X-GLPI-Realtime-Cache");
    if (cacheHeader) this.onCacheHeader?.(cacheHeader);
    if (!resp.ok && resp.status !== 403) return null;
    try {
      return await resp.json();
    } catch {
      return null;
    }
  }
}
