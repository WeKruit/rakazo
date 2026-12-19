import { describe, expect, it } from "vitest";
import { emailFieldsToMarkers, emailMarkersToFields, fillEmailFields } from "./email-fields.js";

describe("email fields", () => {
  it("fills each field for one person, blanks the ones they lack and keeps unknown fields", () => {
    expect(
      fillEmailFields("Hi {{firstName}} {{ last_name }} at {{companyName}}, {{role}}", {
        first_name: "Ada",
        last_name: "Lovelace",
      }),
    ).toBe("Hi Ada Lovelace at , {{role}}");
  });

  it("edits through readable markers and stores the sender's variables again", () => {
    const stored = "Hi {{first_name}}, how is {{companyName}}? {{personalization}}";
    const shown = emailFieldsToMarkers(stored);
    expect(shown).toBe("Hi [First name], how is [Company]? {{personalization}}");
    expect(emailMarkersToFields(`${shown} Thanks [First name]`)).toBe(
      "Hi {{firstName}}, how is {{companyName}}? {{personalization}} Thanks {{firstName}}",
    );
  });
});
