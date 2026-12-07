-- Phase 11D READ-ONLY duplicate detection report. Contains only SELECT statements.
-- 1) Verified-phone duplicates: several individual rows for one salesperson sharing a phone number.
SELECT c.salesperson_id, c.phone_number, COUNT(*) AS row_count,
       ARRAY_AGG(c.id ORDER BY c.created_at) AS customer_ids,
       ARRAY_AGG(c.whatsapp_id ORDER BY c.created_at) AS whatsapp_keys
FROM customers c
WHERE c.contact_type = 'individual' AND c.phone_number IS NOT NULL
GROUP BY c.salesperson_id, c.phone_number
HAVING COUNT(*) > 1;

-- 2) LID rows whose verified LID->PN mapping points at a phone that already has a PN-keyed row.
SELECT lm.salesperson_id, lm.lid_jid, lm.phone_jid, lid_row.id AS lid_customer_id, pn_row.id AS pn_customer_id
FROM lid_mappings lm
JOIN customers lid_row ON lid_row.salesperson_id = lm.salesperson_id AND lid_row.whatsapp_id = lm.lid_jid
JOIN customers pn_row ON pn_row.salesperson_id = lm.salesperson_id AND pn_row.whatsapp_id = lm.phone_jid
WHERE lid_row.id <> pn_row.id;

-- 3) Group rows wrongly typed as individuals (or phone-numbered).
SELECT id, salesperson_id, whatsapp_id, contact_type, phone_number
FROM customers
WHERE whatsapp_id LIKE '%@g.us' AND (contact_type <> 'group' OR phone_number IS NOT NULL);

-- 4) Conversations per duplicate group (to size the consolidation).
SELECT c.salesperson_id, c.phone_number, c.id AS customer_id, COUNT(conv.id) AS conversations,
       MAX(conv.last_message_at) AS latest_message_at
FROM customers c
LEFT JOIN conversations conv ON conv.customer_id = c.id
WHERE c.phone_number IN (
  SELECT phone_number FROM customers
  WHERE contact_type = 'individual' AND phone_number IS NOT NULL
  GROUP BY salesperson_id, phone_number HAVING COUNT(*) > 1)
GROUP BY c.salesperson_id, c.phone_number, c.id
ORDER BY c.phone_number, latest_message_at DESC NULLS LAST;
