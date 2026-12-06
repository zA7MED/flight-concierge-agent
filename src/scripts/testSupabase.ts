// src/scripts/testSupabase.ts
import "dotenv/config";
import { getSavedProfileByPhone, getSupabaseClient } from "../config/supabase.js";

async function main() {
  const supabase = getSupabaseClient();
  const tables = ["profiles", "sessions", "checkout_sessions", "orders"];

  for (const table of tables) {
    const { error } = await supabase.from(table).select("*").limit(1);

    if (error) {
      throw new Error(
        `Table '${table}' check failed: ${error.message || JSON.stringify(error)}`
      );
    }
  }

  const ahmed = await getSavedProfileByPhone("whatsapp:+971501234567");
  const sara = await getSavedProfileByPhone("whatsapp:+971509876543");

  console.log("Supabase connection and schema verified:", {
    tablesChecked: tables,
    ahmedProfile: ahmed ? `${ahmed.givenName} ${ahmed.familyName} (${ahmed.preferredLanguage})` : null,
    saraProfile: sara ? `${sara.givenName} ${sara.familyName} (${sara.preferredLanguage})` : null,
  });
}

main().catch((err) => {
  console.error("Supabase test failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
