-- Who a token belongs to.
--
-- The bank feed (Pluggy / Open Finance) is configured per deployment, with one
-- set of credentials in the server's environment, while sign-up stays open.
-- Without a check, anyone who created an account here and generated a token
-- could ask the MCP server for the owner's bank statement. The server compares
-- the caller's user id against PLUGGY_OWNER_USER_ID before touching the bank,
-- and this is how it learns that id.
--
-- It reveals nothing a token holder does not already have: the id of the
-- account the token was issued for.

create or replace function public.api_whoami(p_token text)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
begin
  return public.api_user_for_token(p_token);
end;
$$;

revoke all on function public.api_whoami(text) from public;
grant execute on function public.api_whoami(text) to anon, authenticated;
