SET statement_timeout = 0;

-- Addresses stay with the account that took them (user 12-20 18:48: no taking back, the mail would
-- lose track); the idle-return function of the two earlier migrations is removed.
DROP FUNCTION IF EXISTS public.rakazo_return_idle_pool_mailbox();
