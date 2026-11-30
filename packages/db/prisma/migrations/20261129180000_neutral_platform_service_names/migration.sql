SET statement_timeout = 0;
-- The model reads a connection's name (team roster, "not connected" results), so a platform
-- service is named by what it does, never by its supplier (plan step 14e). Only the rows the
-- recruiting preset created under the supplier's name change; a renamed connection keeps its name.
UPDATE mcp_servers
SET name = 'Contact lookup', "updatedAt" = now()
WHERE slug = 'fullenrich' AND endpoint = 'https://mcp.fullenrich.com/mcp' AND name = 'FullEnrich';

UPDATE mcp_servers
SET name = 'Email sending', "updatedAt" = now()
WHERE slug = 'instantly' AND endpoint = 'https://mcp.instantly.ai/mcp' AND name = 'Instantly';
