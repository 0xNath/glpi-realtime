<?php

/**
 * @license GPL-3.0-or-later
 */

namespace GlpiPlugin\Realtime;

use Session;

/**
 * When each user last displayed each ticket, change or problem, and what others added to
 * its timeline since: the item's form marks them, with a line where the user stopped
 * reading. Only ids leave here; the timeline itself is GLPI's, which shows each user what
 * they may see (an id of something they may not see matches nothing on their page).
 */
final class Reads
{
    public const TABLE = 'glpi_plugin_realtime_reads';
    public const ITEMTYPES = ['Ticket', 'Change', 'Problem'];
    /** Rows of users who did not come back for this long go (daily purge). */
    public const KEEP_DAYS = 180;
    /** Entries marked at most: a timeline is not a backlog. */
    private const MAX = 100;

    /**
     * Since when the user has not seen the item: their last visit; for a first visit,
     * their oldest unread notification on it (what the bell told them about); else null
     * (nothing is marked on an item the user discovers).
     */
    public static function since(int $uid, string $type, int $id): ?string
    {
        global $DB;
        $row = $DB->request([
            'SELECT' => ['date_read'], 'FROM' => self::TABLE,
            'WHERE'  => ['users_id' => $uid, 'itemtype' => $type, 'items_id' => $id],
        ])->current();
        if ($row) {
            return (string) $row['date_read'];
        }
        $row = $DB->request([
            'SELECT' => ['date_creation'], 'FROM' => Inbox::TABLE,
            'WHERE'  => ['users_id' => $uid, 'itemtype' => $type, 'items_id' => $id, 'is_read' => 0],
            'ORDER'  => ['date_creation ASC'], 'LIMIT' => 1,
        ])->current();
        // A second before: the notification and its followup are written in one request.
        return $row ? date('Y-m-d H:i:s', (int) strtotime((string) $row['date_creation']) - 1) : null;
    }

    public static function touch(int $uid, string $type, int $id): void
    {
        global $DB;
        $DB->updateOrInsert(self::TABLE, ['date_read' => date('Y-m-d H:i:s')], ['users_id' => $uid, 'itemtype' => $type, 'items_id' => $id]);
    }

    /**
     * Timeline entries others added since $since, as GLPI's timeline names them
     * (`data-itemtype`, `data-items-id`, and `data-item-action` for approvals):
     * "ITILFollowup:12", "TicketTask:3", "Document_Item:7" (the document's id),
     * "TicketValidation:2:validation-answer"...
     *
     * @return list<string>
     */
    public static function newEntries(int $uid, string $type, int $id, string $since): array
    {
        global $DB;
        $fk = GlpiDirectory::LINKS[$type][2] ?? null;
        if ($fk === null) {
            return [];
        }
        // Strictly after the last visit. GLPI's dates are to the second: a visit recorded in
        // the second an entry was written (the live timeline refreshes within a second of a
        // followup, and that refresh records the visit) must not mark it new again. The
        // price: an entry written in the second the user leaves the page is not marked.
        $after = ['>', $since];
        $others = ['<>', $uid];
        $out = [];
        $add = static function (string $prefix, iterable $rows, string $idField = 'id', string $suffix = '') use (&$out): void {
            foreach ($rows as $r) {
                $out[] = $prefix . ':' . (int) $r[$idField] . $suffix;
            }
        };
        $byItem = ['itemtype' => $type, 'items_id' => $id];
        $limit = ['LIMIT' => self::MAX];
        // Private and public visibility match GLPI's own canViewItem()/canView() rules so even
        // raw entry IDs are never leaked to users who lack the corresponding rights.
        // (GLPI 11's Session::haveRight() returns the profile's bits, an int: hence the casts.)
        $private = static fn(bool $canSee) => $canSee ? [] : ['is_private' => 0];
        $isCentral = Session::getCurrentInterface() === 'central';
        $myGroups = array_values(array_unique(array_filter(
            array_map('intval', (array) ($_SESSION['glpigroups'] ?? [])),
            static fn(int $g): bool => $g > 0
        )));

        $canSeePrivateFollowup = (bool) Session::haveRight('followup', \ITILFollowup::SEEPRIVATE);
        $canSeePublicFollowup = (bool) Session::haveRight('followup', \ITILFollowup::SEEPUBLIC);
        if ($canSeePrivateFollowup || $canSeePublicFollowup) {
            $add('ITILFollowup', $DB->request(['SELECT' => ['id'], 'FROM' => 'glpi_itilfollowups', 'WHERE' => $byItem + ['date_creation' => $after, 'users_id' => $others] + $private($canSeePrivateFollowup)] + $limit));
        }

        $add('ITILSolution', $DB->request(['SELECT' => ['id'], 'FROM' => 'glpi_itilsolutions', 'WHERE' => $byItem + ['date_creation' => $after, 'users_id' => $others]] + $limit));

        // Documents are private only from GLPI 12 on.
        $seePrivateDoc = Compat::documentSeePrivateRight();
        $docPrivate = $DB->fieldExists('glpi_documents_items', 'is_private')
            ? $private($seePrivateDoc !== null && (bool) Session::haveRight('document', $seePrivateDoc))
            : [];
        $add('Document_Item', $DB->request(['SELECT' => ['documents_id'], 'FROM' => 'glpi_documents_items', 'WHERE' => $byItem + ['date_creation' => $after, 'users_id' => $others] + $docPrivate] + $limit), 'documents_id');

        $task = "{$type}Task";
        $canSeePrivateTask = (bool) Session::haveRight('task', \CommonITILTask::SEEPRIVATE);
        $canSeePublicTask = (bool) Session::haveRight('task', \CommonITILTask::SEEPUBLIC);
        if ($canSeePrivateTask) {
            $add($task, $DB->request(['SELECT' => ['id'], 'FROM' => $task::getTable(), 'WHERE' => [$fk => $id, 'date_creation' => $after, 'users_id' => $others]] + $limit));
        } elseif ($canSeePublicTask) {
            $taskVis = [['is_private' => 0]];
            if ($isCentral) {
                $taskVis[] = ['users_id_tech' => $uid];
                if ($myGroups !== [] && (bool) Session::haveRight('task', \CommonITILTask::SEEPRIVATEGROUPS)) {
                    $taskVis[] = ['groups_id_tech' => $myGroups];
                }
            }
            $taskWhere = [$fk => $id, 'date_creation' => $after, 'users_id' => $others];
            $taskWhere[] = count($taskVis) === 1 ? $taskVis[0] : ['OR' => $taskVis];
            $add($task, $DB->request(['SELECT' => ['id'], 'FROM' => $task::getTable(), 'WHERE' => $taskWhere] + $limit));
        }

        $validation = "{$type}Validation";
        // Approvals: technicians' business (GLPI's timeline gates them on $validation::canView()).
        if (class_exists($validation) && is_a($validation, \CommonITILValidation::class, true) && $isCentral && $validation::canView()) {
            $table = $validation::getTable();
            $add($validation, $DB->request(['SELECT' => ['id'], 'FROM' => $table, 'WHERE' => [$fk => $id, 'submission_date' => $after, 'users_id' => $others]] + $limit), 'id', ':validation-request');
            $add($validation, $DB->request(['SELECT' => ['id'], 'FROM' => $table, 'WHERE' => [$fk => $id, 'validation_date' => $after, 'users_id_validate' => $others]] + $limit), 'id', ':validation-answer');
        }
        return array_slice($out, 0, self::MAX);
    }

    /**
     * The item's form: what is new for the user (a hidden element the client reads), then
     * this visit is recorded. Returns the HTML to print ('' when nothing is new).
     */
    public static function onForm(int $uid, string $type, int $id): string
    {
        if (!in_array($type, self::ITEMTYPES, true)) {
            return '';
        }
        $since = self::since($uid, $type, $id);
        $entries = $since === null ? [] : self::newEntries($uid, $type, $id, $since);
        self::touch($uid, $type, $id);
        if ($entries === []) {
            return '';
        }
        return sprintf('<span hidden data-glpi-realtime-unread="%s"></span>', htmlescape((string) json_encode($entries)));
    }

    public static function purge(): int
    {
        global $DB;
        $DB->delete(self::TABLE, ['date_read' => ['<', date('Y-m-d H:i:s', time() - self::KEEP_DAYS * DAY_TIMESTAMP)]]);
        return Compat::affectedRows($DB);
    }
}
