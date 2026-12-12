(function () {
    window.unibioProfileDisplayName = function (profile, authUser) {
        const email = String(authUser && authUser.email || "").trim();
        const profileName = String(profile && profile.display_name || "").trim();
        if (profileName && profileName.toLowerCase() !== email.toLowerCase()) return profileName;

        const metadata = authUser && authUser.user_metadata || {};
        const metadataName = [metadata.full_name, metadata.name, metadata.display_name]
            .find(value => typeof value === "string" && value.trim() &&
                value.trim().toLowerCase() !== email.toLowerCase());
        if (metadataName) return metadataName.trim();

        const localPart = email.split("@")[0].replace(/[._-]+/g, " ").trim();
        return localPart.replace(/\b[a-z]/g, letter => letter.toUpperCase()) || "User";
    };

    window.unibioProfileRole = function (profile, authUser) {
        const role = String(profile && profile.role || "").trim();
        const metadataRole = String(authUser && authUser.user_metadata && authUser.user_metadata.role || "").trim();
        if ((!role || ["staff", "staff member", "user"].includes(role.toLowerCase())) && metadataRole) {
            return metadataRole;
        }
        return role || "Staff";
    };

    const config = window.UNIBIO_SUPABASE_CONFIG;
    if (!window.supabase || !window.supabase.createClient) {
        window.unibioSupabaseError = "Supabase client could not load. Check your internet connection.";
        return;
    }

    if (!config || !config.url || config.url.includes("YOUR_PROJECT_ID") ||
        !config.anonKey || config.anonKey.includes("YOUR_SUPABASE_ANON_KEY")) {
        window.unibioSupabaseError = "Supabase is not configured. Update supabase-config.js with your project URL and anon key.";
        return;
    }

    try {
        window.unibioSupabase = window.supabase.createClient(config.url, config.anonKey, {
            auth: {
                autoRefreshToken: true,
                detectSessionInUrl: true,
                persistSession: true
            }
        });
    } catch (error) {
        window.unibioSupabaseError = "Supabase configuration is invalid: " + error.message;
    }
})();
