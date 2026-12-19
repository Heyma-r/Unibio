# Unibio

## Shared database setup (Supabase)

The app uses Supabase Auth and a shared JSONB state row. All staff with configured accounts can access the same app data. The browser only contains the Supabase project URL and public anon key; never put a `service_role` key in this app.

1. Create a Supabase project.
2. In the Supabase SQL Editor, run [`supabase-schema.sql`](./supabase-schema.sql).
3. In Supabase Auth settings, turn off public sign-ups. Create each staff account from the Supabase dashboard.
4. For each account, add a profile using the user's Auth UUID:

   ```sql
   insert into public.app_profiles (id, username, display_name, role, site)
   select id, 'staffname', 'Staff Name', 'Purchase Executive', 'Unibio (India) Hatcheries Pvt Ltd'
   from auth.users
   where email = 'staff@company.com';
   ```

5. Copy the project URL and anon/public key from Supabase into [`supabase-config.js`](./supabase-config.js).
6. Deploy all app files to the same web origin and open `login.html`. Include `Product_Master_All_Sites.xlsx` and `Site_Management.xlsx` if those workbooks are part of your deployment; they are used to sync the product prices/GST and site addresses into shared state. Accounts can sign in with their configured username or provisioned email and password. Usernames are case-insensitive and must be unique.

The first successful sign-in initializes a fresh shared dataset with the app's product/vendor masters and no POs, GRNs, bills, or stock movements. Existing browser data is not uploaded or changed; keep the original browser data as a backup. After the shared setup, refresh the app on another device to load the latest shared data. If simultaneous edits conflict, the app blocks further saves and asks the user to reload rather than overwrite newer data.

Site Management shows distinct sites with saved addresses by default. Use the toggle to show sites with missing addresses when you need to add them.

Product Master workbook tabs are matched to configured sites using normalized names and known aliases. Repeated supplier/product/pack-size entries are merged when shared state loads or a workbook is imported.

Profile names and designations are read from the `app_profiles` row whose `id` matches the signed-in Supabase Auth user's UUID. To verify the exact row used by an account:

```sql
select auth_user.id, auth_user.email, profile.username, profile.display_name, profile.role, profile.site
from auth.users as auth_user
left join public.app_profiles as profile on profile.id = auth_user.id
where lower(auth_user.email) = lower('staff@company.com');
```

Update the matching profile row by its Auth UUID if its displayed name or role is wrong. After deploying updated HTML, hard-refresh the browser so it does not keep an older login/app page.

To update the profile for a specific login email without guessing its UUID:

```sql
update public.app_profiles as profile
set display_name = 'Correct Name',
    role = 'Correct Designation'
from auth.users as auth_user
where profile.id = auth_user.id
  and lower(auth_user.email) = lower('staff@company.com');
```

The app falls back to the Auth user's name metadata, then a title-cased email name, only when `display_name` is blank or identical to the email. It uses Auth metadata for the role only when the profile role is a generic default.

Accounts with the profile role `Store In-charge` see only the GRN/Bill, All GRN, Inventory, and Reports tabs shown for inventory staff. Other roles continue to see the full navigation. Set the role in `app_profiles` to enable this restricted view:

```sql
update public.app_profiles as profile
set role = 'Store In-charge'
from auth.users as auth_user
where profile.id = auth_user.id
  and lower(auth_user.email) = lower('store@company.com');
```

Update existing email login with username login with this Query.

```sql
update public.app_profiles
set username = 'staffname'
where id = (
    select id from auth.users
    where lower(email) = lower('staff@company.com')
);
```

To verify that the username and email are correctly linked:

```sql
select
    profile.username,
    users.email
from public.app_profiles as profile
join auth.users as users on users.id = profile.id
where lower(trim(profile.username)) = lower(trim('YOUR_USERNAME'));
```

Update existing table

```sql
  UPDATE public.app_profiles
SET username = 'BMR(N).QC'
WHERE username = 'BMR(N)@123'
RETURNING username;
```

## Delete shared website data

Run these queries in the Supabase SQL Editor. They permanently delete data from the shared `public.unibio_app_state` row.

### Delete all shared application data

This removes the shared state. The next successful sign-in creates a fresh dataset with the app's product/vendor masters and no POs, GRNs, bills, or stock movements.

```sql
DELETE FROM public.unibio_app_state
WHERE id = 'shared';
```

After running this query, sign out and sign in again. Reload every open app page.

### Delete one PO and its linked records

Replace `1633` with the PO number to delete. This removes:

- The specified PO
- Its linked GRNs
- Bills linked to the PO
- Stock movements created from those GRNs

```sql
DO $$
DECLARE
    v_po text := '1633';
    v_data jsonb;
    v_grn_ids text[];
    v_pos_before integer;
    v_grns_before integer;
    v_bills_before integer;
    v_mv_before integer;
BEGIN
    SELECT data
    INTO v_data
    FROM public.unibio_app_state
    WHERE id = 'shared'
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Shared application state was not found';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM jsonb_array_elements(COALESCE(v_data->'pos', '[]')) p
        WHERE p->>'id' = v_po
    ) THEN
        RAISE EXCEPTION 'PO % was not found', v_po;
    END IF;

    v_grn_ids := ARRAY(
        SELECT g->>'id'
        FROM jsonb_array_elements(COALESCE(v_data->'grns', '[]')) g
        WHERE g->>'po' = v_po
    );

    v_pos_before := jsonb_array_length(COALESCE(v_data->'pos', '[]'));
    v_grns_before := jsonb_array_length(COALESCE(v_data->'grns', '[]'));
    v_bills_before := jsonb_array_length(COALESCE(v_data->'bills', '[]'));
    v_mv_before := jsonb_array_length(COALESCE(v_data->'mv', '[]'));

    v_data := jsonb_set(
        v_data,
        '{pos}',
        COALESCE((
            SELECT jsonb_agg(p)
            FROM jsonb_array_elements(COALESCE(v_data->'pos', '[]')) p
            WHERE COALESCE(p->>'id', '') <> v_po
        ), '[]'::jsonb)
    );

    v_data := jsonb_set(
        v_data,
        '{grns}',
        COALESCE((
            SELECT jsonb_agg(g)
            FROM jsonb_array_elements(COALESCE(v_data->'grns', '[]')) g
            WHERE COALESCE(g->>'po', '') <> v_po
        ), '[]'::jsonb)
    );

    v_data := jsonb_set(
        v_data,
        '{bills}',
        COALESCE((
            SELECT jsonb_agg(b)
            FROM jsonb_array_elements(COALESCE(v_data->'bills', '[]')) b
            WHERE COALESCE(b->>'po', '') <> v_po
        ), '[]'::jsonb)
    );

    v_data := jsonb_set(
        v_data,
        '{mv}',
        COALESCE((
            SELECT jsonb_agg(m)
            FROM jsonb_array_elements(COALESCE(v_data->'mv', '[]')) m
            WHERE NOT (
                COALESCE(m->>'source', '') = 'GRN'
                AND COALESCE(m->>'grn', '') = ANY(v_grn_ids)
            )
        ), '[]'::jsonb)
    );

    UPDATE public.unibio_app_state
    SET data = v_data,
        version = version + 1,
        updated_at = now()
    WHERE id = 'shared';

    RAISE NOTICE 'Deleted PO %: PO %, GRN %, bills %, stock movements %',
        v_po,
        v_pos_before - jsonb_array_length(v_data->'pos'),
        v_grns_before - jsonb_array_length(v_data->'grns'),
        v_bills_before - jsonb_array_length(v_data->'bills'),
        v_mv_before - jsonb_array_length(v_data->'mv');
END $$;
```

After running this query, reload every open app page. The PO number must match the `id` stored in the shared JSON data.
