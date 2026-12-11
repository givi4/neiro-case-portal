# Psychological Case Portal

A self-hosted portal for psychologists and clinicians: client cases, 19 scored tests and 2 clinical interview forms, QEEG map storage, and print-ready PDF reports. All data stays on the host computer, and nothing is sent over the internet.

## Start it

Requires [Node.js](https://nodejs.org) 22.13 or newer. Double-click `start-portal.cmd`, or run:

```bash
npm install
```

```bash
npm start
```

The console prints the addresses to use, for example `https://192.168.1.20:8443`.

## Before sharing it on the network

**1. Set the PINs.** A therapist with no PIN chooses one the first time they enter, so anyone on the network could claim an unused profile. Set each PIN on the host first, or have each therapist enter straight away:

```bash
npm run pin -- set "Davit Eradze" 1234
```

**2. Allow the portal through Windows Firewall.** Run this once from an Administrator PowerShell window. It opens the port to the local subnet only, on Private networks only:

```bash
powershell -ExecutionPolicy Bypass -File scripts\allow-on-network.ps1
```

**3. Check the master key.** From any device on the network, the master key can reset any therapist's PIN, which also opens that therapist's cases, and can rename or delete therapists. Only give it to people who should have that access. See [Administration](#administration) for how to change it.

**4. Check the network type.** The firewall rule does not apply on a network marked Public. If you trust the network, change it in Settings > Network & internet > Properties > Private network.

**5. Check the router.** Client isolation (often called AP isolation, and usually on for guest networks) stops devices reaching each other, so it must be off. Reserving the host's IP address in the router keeps the portal's address from changing.

**6. Trust the certificate on each device.** The portal uses a self-signed HTTPS certificate created on the host, so browsers warn on first visit. Check the address is the portal's, then choose Advanced > Proceed. The host must stay on and awake while people use the portal.

## How it works

- **Assessments** can be filled in on any device on the network without a PIN. The person submitting sees only a confirmation. Scores appear in the therapist's panel. If the assigned therapist is signed in on that device, they see the result immediately.
- **Georgian forms:** each assessment form has an English / ქართული switch at the top. Client details and answers are kept when switching, and the device remembers the choice. Both languages score the same. Each result records which form was used, and the report shows "Georgian form" where it applies. The rest of the portal, including the home page and the instrument list, stays in English.
- **Therapists** see only their own clients, enforced on the server for every request. A PIN is needed each time they enter and exit, and the session also ends after 15 idle minutes, when the tab is closed, or when the server restarts. If the session ends while an assessment form is open, the form and its answers stay on the screen. Five wrong PINs trigger a lockout that starts at 1 minute and doubles up to 1 hour.
- **Changing a PIN:** a signed-in therapist chooses Change PIN at the top of the page and enters their current PIN. This signs out their other devices.
- **Forgotten PIN or lockout:** on the PIN entry dialog, choose "Forgot your PIN or locked out?" and enter the master key. This sets a new PIN and signs out that therapist's devices. Five wrong keys lock the reset for everyone, starting at 1 minute and doubling up to 1 hour. Each reset is written to the host's console window with the therapist's name and the device's address.
- **Deleting a client:** at the bottom of a client's page, choose Delete client and enter your PIN. The client moves to Recently deleted, at the bottom of My clients, where the therapist can restore them with everything stored for them.
- **Deleting a QEEG file:** the file moves to Recently deleted files on the client's page, and can be restored from there. A restored file is no longer the baseline, so it needs confirming again.
- **After 15 days:** deleted clients and QEEG files are permanently removed, including their files and database records. The portal checks when it starts and every hour, so anything that falls due while the host is off goes at the next start. Change the period with `deletedRetentionDays` in `config/portal.json`. Copies in earlier backups of the `data` folder are not affected. While they wait, deleted records still sit in the `data` folder.
- **Delete now:** in any Recently deleted list, Delete now skips the rest of the 15 days and permanently removes the item straight away, including its files and database records. A therapist confirms with their PIN. In Administration, the master key session is the confirmation. It only works on items already in Recently deleted, so removing something at once always takes two steps.
- **Administration:** "Open administration" on the start page needs the master key. There you can rename or delete therapists and assign unassigned cases. It closes when you leave the page, reload it, or stay idle for 15 minutes. Each opening is written to the host's console window.
- **Renaming a therapist:** their PIN and cases stay the same. PDF reports made earlier keep the old name, and a renamed therapist's name appears as typed in Georgian reports.
- **Deleting a therapist:** their profile and PIN are removed, and their cases move to Unassigned, including any in Recently deleted. Unassigned cases keep counting in the statistics, but no therapist can see them or their alerts until they are assigned to someone in Administration. The delete dialog warns about any unacknowledged alerts.
- **Business analytics:** "Open analytics" on the start page needs the business passcode, which is set in Administration and must differ from the master key. It shows totals only: activity, who the practice serves, outcomes, case mix, safety, and quality. It closes when you leave the page, reload it, or stay idle for 15 minutes. See [Business analytics](#business-analytics) for how the figures work.
- **Report order:** scales run from most to least severe by the color zone of the latest result: dark red, red, yellow, green, then descriptive, with tests not administered last. An instrument ranks by its worst measure, and within a zone, one with a safety alert comes first. Ties keep the usual test order. Measures inside each instrument follow the same order.
- **Questionnaire export:** on a client's page, "Export all questionnaires (PDF)" prints every completed questionnaire with each question, the answer given, and the scoring. To export one, open its test and choose Export PDF beside that date. The export uses the PDF language menu, and says so when the form was completed in the other language. Questions that did not apply are marked, and optional questions left blank show "Not recorded". Exports are made on request and not saved in the portal, so a copy you save or print stays outside the portal's deletion rules. The wording comes from the current content files, so editing a question also changes it in later exports of older answers.
- **Report language:** choose English or ქართული beside the report button. The device remembers the choice. Both versions use the same scores, and each version names the form used when it differs from the report's language. Text you typed, such as the verbal assessment and clinician notes, is not translated. The screens themselves stay in English, including the analysis preview.
- **Clinical interviews:** Clinical Interview and Sport Interview are filled in by the clinician, with written answers, checklists, and notes. Only the suicide and homicide risk ratings are required. The report shows the risk ratings, distress scores, and the number of boxes ticked in each checklist. The written answers appear on the client's page and in the questionnaire export, not in the report. A form is saved only when it is submitted, so closing the page loses it.
- **Finding a test:** the Assessments list has a search box, Setting buttons (Clinical, Sports, Corporate and wellness), and Situation buttons such as Burnout or Sleep problems. Search accepts English or Georgian words, including symptoms, and Enter opens the top match. A situation lists the tests to start with, then the ones to follow up with. Search and situations always cover every test, because any test may be used with any client. On a client's page, Find a test opens the same list with the client's details already filled in.
- **Pre and Post** labels are automatic: the first administration of an instrument is Pre and later ones are Post. Therapists can relabel them.
- **Alerts** appear for positive asQ screens and for a non-zero answer on the PHQ-9 self-harm item. The interviews raise one for passive or active suicidal ideation, thoughts of death or suicide ticked in the checklist, high homicidal risk, and, in the Sport Interview, self-harm. They stay until the therapist acknowledges them.
- **QEEG:** upload a PDF, confirm it is a baseline Absolute Power QEEG PRO map, then record findings per band. The portal generates the analysis text from `config/qeeg-rules.json`. It does not read the map images itself. The report shows page 2 of the file only.

## Business analytics

**What protects clients:**

- The business passcode opens analytics only. It reaches no client, case, therapist panel, or Administration.
- Groups under 5 clients show as "<5", and 0 stays visible. When hiding one group would let someone work it out by subtraction, the next smallest is hidden too. Change the size with `analyticsMinGroup` in `config/portal.json`.
- Plain activity counts are not hidden: new clients, tests, and reports per period and month, and clients per therapist. They say nothing about a client's condition.
- Periods are fixed (30 days, 90 days, 12 months, all time), because comparing custom date ranges could isolate one person. Comparing the fixed periods can still narrow things down in a small practice, so treat the page as internal.
- Outcomes are not split by therapist, because therapists with harder cases would look worse.
- Deleted clients leave every figure at once. Unassigned clients stay in.

**How the outcome figures work:** each client's Pre result is compared with their latest Post result, using the Pre and Post labels in the case. "Improved" means any change in the better direction, not a clinically proven one. "Left clinical range" is the share who started on the clinical side of the test's cut-off and finished on the other side. For RSES and MoCA, the clinical side is below the cut-off. Tests with no cut-off use the red and dark red zones. Measures with fewer than 5 clients show no figures, and percentages only appear from 5 clients up. asQ, ITQ, and the interviews are left out of outcomes, because their results are categories. SMS-28 and NSI are left out because they have no cut-off or color zones.

**The two exports:**

| File | Contains | Leaves out |
|---|---|---|
| Summary CSV | Every figure on the page for the chosen period | The same hidden groups |
| De-identified results CSV | One row per score for all time: a reference number, age band, sex, test, Pre or Post, month, score, zone | Names, client codes, therapists, exact dates, notes, individual answers, and all asQ and clinical interview results. Age and sex are blanked for combinations under 5 clients. Refused below 5 clients. |

Row data is de-identified, not anonymous: someone who knows a client's age, sex, and test month might still recognise them, and the reference number stays the same between exports so results can be followed over time. Store these files as carefully as other client records, and check your consent wording and legal basis before using them for business purposes.

## Files you may want to change

| File | Purpose |
|---|---|
| `content/instruments.json` | English question wording and response labels. Keep item numbers and option values unchanged. |
| `content/instruments.ka.json` | Georgian question wording and response labels, in the same order |
| `content/interviews.json` | The two clinical interview forms, in both languages. Keep item ids and option values unchanged. |
| `content/library.json` | Groups, situations, and search words for the Assessments list. To add a test to a group or situation, add its id there. A test in no group appears under Other tests. |
| `content/report.ka.json` | Georgian report headings, score labels, and therapist names. New therapists keep the spelling they were added with. |
| `config/scoring.json` | Scoring keys, cut-offs, and color zones. If you change a label, change it in `content/report.ka.json` too. |
| `config/qeeg-rules.json` | Brainwave rule base and required phrasing, in English and Georgian |
| `public/brand/` | Logo on the assessment forms, in English and Georgian. Black is for light screens, white for dark ones. |
| `assets/logo-en.pdf`, `assets/logo-ka.pdf` | Logo on the first page of reports and questionnaire exports. Replace the file to change it, or remove it to leave the logo out. |
| `config/portal.json` | Port, idle timeout, lockout, "new client" window, days deleted items are kept, smallest group analytics will show, upload limit. Its therapist list is only used the first time the portal starts. |

Restart the portal after changing any of these.

## Administration

```bash
npm run pin -- list
```

```bash
npm run pin -- clear "Davit Eradze"
```

`clear` lets the therapist choose a new PIN on their next entry.

To set or change the master key, run this on the host. Only a hash is stored, so the key cannot be read back, and a lost key can only be replaced:

```bash
npm run pin -- master "your new master key"
```

To turn off PIN resets in the portal:

```bash
npm run pin -- master-clear
```

**Backup:** stop the portal and copy the `data` folder, which holds the database, uploaded maps, reports, and certificate. **Protect it:** this folder holds client records and is not encrypted by the portal, so turn on BitLocker or full-disk encryption on the host.

## Decisions made where the source documents were silent or differed

Scoring comes from the "Interpretation and Keys" PDF, the assessment guideline PDF, and the keys and color scales printed on each form. These calls were made where those documents left a gap. Each can be changed in the files above.

| Instrument | Issue | What the portal does |
|---|---|---|
| All | Forms are in Georgian and the app is in English | The Georgian questions, instructions, and section titles match the forms word for word, except where noted below. The English wording is a translation of the forms, not verbatim published English text. Replace it with the licensed originals where you need validated wording. |
| ITQ | The form merges items 7-9 and 16-18 into one row with no answer boxes, but the key scores them as three items each | Uses three separate items: relationships or social life, ability to work, other important parts of life. The Georgian text for these items and their section titles was written for the portal, so a clinician should review it. |
| RIS | Items 3-8 and 10 print only 0-4 with no labels | Uses Never, Rarely, Sometimes, Often, Always, with item 9 reversed as the form states. The Georgian labels were written for the portal. |
| OCI-R, ITQ, ED-15 | The forms abbreviate some response labels | Georgian labels are written out in full |
| PMQ-9, GAD-7 | The forms word the same response differently (ცოტა დღეს, რამდენიმე დღე) | Each form keeps its own wording. Both score 1. |
| Assessment pages | The forms have no text for buttons and messages | The Georgian text for these, and for the sex options, was written for the portal |
| Georgian report | The brief and the key cover the main clinical terms, but not everything on the page | Band descriptions and symptoms follow the brief, and score labels follow the key. Page labels, ITQ status words, and some cut-off labels were written for the portal, so a clinician should review them. |
| Georgian report | The required phrase uses two verbs that take different grammatical cases | Symptoms follow a colon: „... შესაძლოა ასოცირდებოდეს / ვლინდებოდეს: ინსომნია, მიგრენი და აგზნება.“ |
| PHQ-9, Georgian report | The key gives both a classification and a longer description, such as "ზომიერი დეპრესია" | The report shows the shorter "ზომიერი", under the "PHQ-9 (დეპრესიული სიმპტომები)" heading |
| RIS | Item 2 has no option for 5-6 hours (it lists 6-7, then 4-5) | Kept as printed |
| OCI-R | The cut-off is 12, but the form colors 12-21 yellow | Follows the form: yellow from 12, red from 22, dark red from 37. The result still records that it is at or above the cut-off. |
| ED-15 | The key uses > 2.1 for eating concern, but >= 2.1 elsewhere | Follows the key as written |
| ED-15 | Items 11-12 have no stated maximum | Accepts 0-500 |
| Basic Needs | The scale prints 1-4, 5-7, and 8-10, but domain scores are means and can fall between them | Low below 5, Moderate from 5 to below 8, Satisfied from 8 |
| PHQ-15 | Item 4 is marked "(women)" | Hidden when sex is Male and scored as 0 |
| ITQ | This form has no fields for describing the traumatic event or when it happened | Not collected |
| DASS-21 | The supplied form is in English only | The Georgian text is a translation written for the portal. It is not a validated Georgian version, so a clinician should review it before use. |
| DASS-21 | The bands have five levels and the portal has four colors | Severe and Extremely severe are both dark red, and the words tell them apart |
| OLBI | The thresholds are for orientation and there are no Georgian norms | Uses the printed thresholds and labels them as guide thresholds |
| RSES, MoCA | Low scores are the concerning ones | Flags scores below the cut-off: RSES below 15, MoCA below 26 |
| SAS-2 | The form has no instruction for the athlete | The instruction was written for the portal, so a clinician should review it |
| SMS-28, NSI | No cut-off is given | Shows the scores without a color zone |
| MoCA | Drawing and naming need the printed sheet, and the words are language-specific | The clinician gives the test on paper and records the points. The words and sentences stay in Georgian in both versions. The memory trials and cued recall are optional and add no points. MoCA is copyrighted, so check that you may use it. |
| Interviews | The paper forms do not say which answers are required or how to color them | Only the suicide and homicide risk ratings are required. The colors and alerts for the risk ratings were chosen for the portal, so a clinician should review them. Checklist counts have no color and are not a diagnosis. |
| Interviews | The forms ask for the date, specialist, and client details | Taken from the client details page instead of being asked twice |
| Groups and situations | The guideline's sports set lists ABQ and its corporate set lists BPNS, but neither form was supplied | Sports has OLBI and Corporate has the Basic Needs Scale, as in the supplied folders, without the Core set mark. Twelve of the situations, and their starting and follow-up tests, follow the guideline's table. First visit, suicide risk, burnout, self-esteem, well-being, competition anxiety, and sport motivation were added from its test descriptions, and the search words were written for the portal. |
| OCI-R, ASRS | The guideline uses other cut-offs: 21 on the OCI-R total, and 4 marked answers in ASRS Part A | Not applied. Scoring still follows the key: 12 on the OCI-R OCD subscale, and a sum of 14 in ASRS Part A. |

## Tests

```bash
npm test
```

Covers scoring at every cut-off boundary, therapist isolation, PIN rules and lockout, PIN changes and master key resets, administration, business analytics and its small-group rules, deletion and the 15-day purge, upgrading older databases, PDF content and scale order in both languages (including that only source page 2 appears), the test library and its search, and the absence of external network calls.
