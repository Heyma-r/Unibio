# Unibio

## Shared database setup (Supabase)

The app uses Supabase Auth and a shared JSONB state row. All staff with configured accounts can access the same app data. The browser only contains the Supabase project URL and public anon key; never put a `service_role` key in this app.

1. Create a Supabase project.
2. In the Supabase SQL Editor, run [`supabase-schema.sql`](./supabase-schema.sql).
3. In Supabase Auth settings, turn off public sign-ups. Create each staff account from the Supabase dashboard.
4. For each account, add a profile using the user's Auth UUID:

   ```sql
   insert into public.app_profiles (id, display_name, role, site)
   select id, 'Staff Name', 'Purchase Executive', 'Unibio (India) Hatcheries Pvt Ltd'
   from auth.users
   where email = 'staff@company.com';
   ```

5. Copy the project URL and anon/public key from Supabase into [`supabase-config.js`](./supabase-config.js).
6. Deploy all app files to the same web origin and open `login.html`. Include `Product_Master_All_Sites.xlsx` and `Site_Management.xlsx` if those workbooks are part of your deployment; they are used to sync the product prices/GST and site addresses into shared state. Accounts must sign in with their provisioned email and password.

The first successful sign-in initializes a fresh shared dataset with the app's product/vendor masters and no POs, GRNs, bills, or stock movements. Existing browser data is not uploaded or changed; keep the original browser data as a backup. After the shared setup, refresh the app on another device to load the latest shared data. If simultaneous edits conflict, the app blocks further saves and asks the user to reload rather than overwrite newer data.

Site Management shows distinct sites with saved addresses by default. Use the toggle to show sites with missing addresses when you need to add them.

Product Master workbook tabs are matched to configured sites using normalized names and known aliases. Repeated supplier/product/pack-size entries are merged when shared state loads or a workbook is imported.

Profile names and designations are read from the `app_profiles` row whose `id` matches the signed-in Supabase Auth user's UUID. To verify the exact row used by an account:

```sql
select auth_user.id, auth_user.email, profile.display_name, profile.role, profile.site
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