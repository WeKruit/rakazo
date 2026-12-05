-- Rolling back discards deletion markers. Keep a backup of this table if the release will be reapplied.
BEGIN;
DROP TRIGGER register_received_file_insert ON artifacts;
DROP TRIGGER register_received_file_adoption ON artifacts;
DROP FUNCTION register_received_file();
DROP TABLE received_file_receipts;
COMMIT;
