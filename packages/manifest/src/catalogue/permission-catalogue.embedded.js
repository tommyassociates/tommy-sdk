// GENERATED from permission-catalogue.json by scripts/embed-assets.mjs — do not hand-edit.
// Embedded as a JS module so the package loads in BOTH node (the CLI)
// and the browser/vite pipeline (the M1 in-process loader) without fs
// or JSON import attributes.
export default {
  "_comment": "VENDORED FROM plans/refactor-plan/05-deliverables/02-manifest-tooling/permission-catalogue.sample.json — this copy is the runtime source of truth shipped inside @tommy/manifest (a pinned @tommy/manifest version = a pinned catalogue version). The catalogue is FIXED and versioned (Phase 3 Q2) — MPs may only request scopes that appear here; @tommy/manifest validate layer 3 rejects any non-member with the named rule 'permission-not-in-catalogue'. This is the M1 STARTER set (covers every scope the reference manifest uses); the EXHAUSTIVE production catalogue is a deliberate, reviewed Tommy authoring task before M4 (README:68, security-model.md §2) — NOT an M1 gate. Growing it: add entries here, bump catalogueVersion, review. Scope form: verb:resource (verb in read|write|invoke). sensitivity (low|medium|high) drives review attention; deviceCapabilityRequired is checked against the device by the production manifest strip.",
  "catalogueVersion": "0.8.0-starter",
  "categories": [
    "team",
    "directory",
    "attendance",
    "timesheets",
    "scheduling",
    "availability",
    "leave",
    "clients",
    "care_plans",
    "documents",
    "forms",
    "invoicing",
    "training",
    "comms",
    "files",
    "partner",
    "device",
    "actions",
    "platform"
  ],
  "permissions": [
    {
      "scope": "read:team_members",
      "category": "team",
      "title": "Read team members",
      "description": "View team member profiles in scope. Also required to use the team-member picker (tommy.ui).",
      "sensitivity": "medium"
    },
    {
      "scope": "read:team_member_self",
      "category": "team",
      "title": "Read own profile",
      "description": "View the current user's own profile.",
      "sensitivity": "low"
    },
    {
      "scope": "write:team_members",
      "category": "team",
      "title": "Edit team members",
      "description": "Modify team member profiles.",
      "sensitivity": "high"
    },
    {
      "scope": "read:assets",
      "category": "scheduling",
      "title": "Read equipment",
      "description": "Read equipment and bookings within the current member's permitted locations and categories.",
      "sensitivity": "high"
    },
    {
      "scope": "read:locations",
      "category": "directory",
      "title": "Read locations",
      "description": "View locations the user may see. Required for the location picker (tommy.ui) and directory reads. Results are filtered to the user's permitted locations.",
      "sensitivity": "low"
    },
    {
      "scope": "write:locations",
      "category": "directory",
      "title": "Manage locations",
      "description": "Create, update and delete the team's locations. Locations are directory reference data that shifts, timesheets and team members are all assigned against, so a delete is felt across those domains rather than being local to the location record. Held by the `team` MP, which owns directory CRUD (Mason, 2026-08-13) and owns the invite/member surfaces where a location is assigned.",
      "sensitivity": "high"
    },
    {
      "scope": "write:tags",
      "category": "directory",
      "title": "Manage tags, roles and skills",
      "description": "Create, update and delete tags. ONE scope covers roles, skills and free tags because they are ONE table distinguished by a `context` column and served by one endpoint (core/src/api.js createTag/updateTag/deleteTag) — splitting it into three would invent a boundary the data model does not have. Roles in particular gate permissions and pay-template membership, and every tag kind is assigned to team members, shifts and documents, so a delete is felt across those domains rather than being local to the tag row. Held by the `team` MP, which owns directory CRUD (Mason, A.10 2026-08-12) and owns the invite surface where a tag is created. System and protected roles are refused server-side and surfaced read-only through `directory.tags()`'s `system`/`protected` flags.",
      "sensitivity": "high"
    },
    {
      "scope": "read:roles",
      "category": "directory",
      "title": "Read roles",
      "description": "View team roles. Required for the role picker (tommy.ui) and directory reads.",
      "sensitivity": "low"
    },
    {
      "scope": "read:skills",
      "category": "directory",
      "title": "Read skills",
      "description": "View skills. Required for the skill picker (tommy.ui) and directory reads.",
      "sensitivity": "low"
    },
    {
      "scope": "read:tags",
      "category": "directory",
      "title": "Read tags",
      "description": "View tags. Required for the tag picker (tommy.ui) and directory reads.",
      "sensitivity": "low"
    },
    {
      "scope": "read:attendance",
      "category": "attendance",
      "title": "Read attendance",
      "description": "View clock-in/out records.",
      "sensitivity": "medium"
    },
    {
      "scope": "write:attendance",
      "category": "attendance",
      "title": "Record attendance",
      "description": "Create or edit attendance records.",
      "sensitivity": "high"
    },
    {
      "scope": "read:timesheets",
      "category": "timesheets",
      "title": "Read timesheets",
      "description": "View timesheet data.",
      "sensitivity": "medium"
    },
    {
      "scope": "read:pay_templates",
      "category": "timesheets",
      "title": "Read pay templates",
      "description": "View the team's pay templates (rates and allowances) for pickers and pay estimates. Served as a platform read to every MP that needs a pay template picker; the `payroll` MP owns the domain and holds the write scope.",
      "sensitivity": "medium"
    },
    {
      "scope": "write:pay_templates",
      "category": "timesheets",
      "title": "Manage pay templates",
      "description": "Create, edit, copy and delete the team's pay templates and their pay rules, install templates from an award library and move them to a newer library version. Pay templates decide what every shift and timesheet costs, so a change is felt across scheduling, timesheets and payroll exports. Held by the `payroll` MP, which owns the pay template settings.",
      "sensitivity": "high"
    },
    {
      "scope": "read:employee_facts",
      "category": "timesheets",
      "title": "Read employee pay facts",
      "description": "View the facts recorded about team members for their pay (agreed hours, agreements, qualifications, trainee and apprentice details), the facts the team can record, and which ones a pay template is missing. The host serves a fact only to a viewer who may see it: sensitive facts (rates, salary, schooling) also need the viewer's wage access.",
      "sensitivity": "high"
    },
    {
      "scope": "write:employee_facts",
      "category": "timesheets",
      "title": "Record employee pay facts",
      "description": "Record and change team members' pay facts by date, answer what a pay template needs for the people it reaches, and add the team's own custom facts. These facts change what shifts and timesheets cost.",
      "sensitivity": "high"
    },
    {
      "scope": "read:reporting_lines",
      "category": "team",
      "title": "Read who reports to whom",
      "description": "View each team member's managers and main manager, the people who report to the viewer, and the list of people who still need a main manager. The host serves a person only to a viewer who may see them.",
      "sensitivity": "medium"
    },
    {
      "scope": "read:job_details",
      "category": "team",
      "title": "Read job details",
      "description": "View team members' job details by date (job title, contract type, start date, probation end and the team's own job fields) and the job fields the team can record. Job details never change pay. The host serves them only to a viewer who may see them.",
      "sensitivity": "high"
    },
    {
      "scope": "read:staff_records",
      "category": "team",
      "title": "Read staff records",
      "description": "View the staff records the viewer may see, section by section: personal details, job, pay, emergency contacts, team fields and changes waiting for a decision, with the team's job titles and departments. The host serves each section only to a viewer who holds its right, and the server records who opened another person's emergency contacts.",
      "sensitivity": "high"
    },
    {
      "scope": "read:org_chart",
      "category": "team",
      "title": "Read the org chart",
      "description": "View the team's chart of who reports to whom, the staff directory and the list of gaps in the chart. Never a private detail of a person. The host serves them only to a viewer who may see the org chart.",
      "sensitivity": "medium"
    },
    {
      "scope": "read:positions",
      "category": "team",
      "title": "Read positions",
      "description": "View the positions a team plans, at the places the viewer may see: their hours and seats, who holds them, which are vacant and who they report to, and the positions the viewer holds. It is a plan and carries no pay. The host serves them only to a viewer who may see positions.",
      "sensitivity": "medium"
    },
    {
      "scope": "read:skill_levels",
      "category": "team",
      "title": "Read skill levels",
      "description": "View team members' skill levels with their history and notes, what each role and location needs, who meets it, and the skills set-up. The host serves a person's levels only to a viewer who may see them.",
      "sensitivity": "high"
    },
    {
      "scope": "write:skill_levels",
      "category": "team",
      "title": "Change skill levels",
      "description": "Set, suggest and answer skill levels, attach photos to them, and change the skills set-up, needs and roster rules. The server decides who may change each one.",
      "sensitivity": "high"
    },
    {
      "scope": "write:timesheets",
      "category": "timesheets",
      "title": "Write timesheets",
      "description": "Create or edit timesheet entries.",
      "sensitivity": "high"
    },
    {
      "scope": "invoke:timesheet_submit",
      "category": "timesheets",
      "title": "Submit timesheets",
      "description": "Submit a timesheet for approval.",
      "sensitivity": "high"
    },
    {
      "scope": "read:shifts",
      "category": "scheduling",
      "title": "Read shifts",
      "description": "View the roster and shifts.",
      "sensitivity": "low"
    },
    {
      "scope": "write:shifts",
      "category": "scheduling",
      "title": "Write shifts",
      "description": "Create or edit shifts.",
      "sensitivity": "high"
    },
    {
      "scope": "read:availability",
      "category": "availability",
      "title": "Read availability",
      "description": "View preferred shifts, availability windows and regular hours.",
      "sensitivity": "medium"
    },
    {
      "scope": "write:availability",
      "category": "availability",
      "title": "Write availability",
      "description": "Set preferred shifts, regular hours and lock/unlock availability windows.",
      "sensitivity": "medium"
    },
    {
      "scope": "read:leave",
      "category": "leave",
      "title": "Read leave",
      "description": "View leave requests and balances.",
      "sensitivity": "medium"
    },
    {
      "scope": "write:leave",
      "category": "leave",
      "title": "Write leave",
      "description": "Create or edit leave requests.",
      "sensitivity": "medium"
    },
    {
      "scope": "read:clients",
      "category": "clients",
      "title": "Read clients",
      "description": "View client records.",
      "sensitivity": "high"
    },
    {
      "scope": "write:clients",
      "category": "clients",
      "title": "Write clients",
      "description": "Create or edit client records.",
      "sensitivity": "high"
    },
    {
      "scope": "read:care_plans",
      "category": "care_plans",
      "title": "Read care plans",
      "description": "View NDIS care plans, service agreements, participant NDIS numbers, price items and budget health. Added 0.3.0-starter for the Invoicing MP's NDIS line-item generation, which reads care-plans.participant_ndis_number / ndis_price / budget_health across the bus.",
      "sensitivity": "high"
    },
    {
      "scope": "read:documents",
      "category": "documents",
      "title": "Read documents",
      "description": "View documents in scope.",
      "sensitivity": "medium"
    },
    {
      "scope": "write:documents",
      "category": "documents",
      "title": "Write documents",
      "description": "Upload or edit documents.",
      "sensitivity": "high"
    },
    {
      "scope": "read:forms",
      "category": "forms",
      "title": "Read forms",
      "description": "View form definitions and submissions.",
      "sensitivity": "medium"
    },
    {
      "scope": "write:forms",
      "category": "forms",
      "title": "Write forms",
      "description": "Create forms or submit responses.",
      "sensitivity": "medium"
    },
    {
      "scope": "read:invoices",
      "category": "invoicing",
      "title": "Read invoices",
      "description": "View invoices.",
      "sensitivity": "high"
    },
    {
      "scope": "write:invoices",
      "category": "invoicing",
      "title": "Write invoices",
      "description": "Create or edit invoices.",
      "sensitivity": "high"
    },
    {
      "scope": "invoke:accounting_sync",
      "category": "invoicing",
      "title": "Sync to accounting",
      "description": "Push data to a connected accounting integration (Xero/MYOB/QuickBooks/Reckon).",
      "sensitivity": "high"
    },
    {
      "scope": "read:training",
      "category": "training",
      "title": "Read training",
      "description": "View training content and progress.",
      "sensitivity": "low"
    },
    {
      "scope": "write:training_progress",
      "category": "training",
      "title": "Write training progress",
      "description": "Record training completion.",
      "sensitivity": "low"
    },
    {
      "scope": "write:training",
      "category": "training",
      "title": "Manage training content",
      "description": "Create, edit or delete training videos and their watch-requirement definitions (video-kind DocumentType + the Video asset). Distinct from write:training_progress, which only records that a worker watched a video.",
      "sensitivity": "medium"
    },
    {
      "scope": "read:partner",
      "category": "partner",
      "title": "Read partner portal",
      "description": "View the partner organisation's profile, managed teams, referral codes, payouts and metrics rollup. Scopes reads to the managing partner (X-Partner-Id).",
      "sensitivity": "high"
    },
    {
      "scope": "write:partner",
      "category": "partner",
      "title": "Manage partner portal",
      "description": "Create/edit/delete the partner's managed teams and referral codes, and enter a managed team (a host-mediated account switch). Does not cover the public referral-attribution or reward ledger, which remain server-side.",
      "sensitivity": "high"
    },
    {
      "scope": "read:messages",
      "category": "comms",
      "title": "Read messages",
      "description": "View team messages.",
      "sensitivity": "high"
    },
    {
      "scope": "read:messages_inbound",
      "category": "comms",
      "title": "Subscribe to inbound messages",
      "description": "Receive inbound message/read/typing/block triggers from Team Comms as they arrive. Default-deny — an MP granted this sees only ACL-filtered events for conversations its installer may see. The inbound-notification privacy gate.",
      "sensitivity": "high"
    },
    {
      "scope": "write:messages",
      "category": "comms",
      "title": "Send messages",
      "description": "Send team messages.",
      "sensitivity": "high"
    },
    {
      "scope": "read:calls",
      "category": "comms",
      "title": "Read call history",
      "description": "Read voice/video call records and their participants — call history, per-call detail, and the tenant's calling feature flags.",
      "sensitivity": "high"
    },
    {
      "scope": "write:calls",
      "category": "comms",
      "title": "Start and end calls",
      "description": "Create, join, decline and end voice/video calls on the member's behalf.",
      "sensitivity": "high"
    },
    {
      "scope": "read:files",
      "category": "files",
      "title": "Read files",
      "description": "Read files from the MP's own storage scope.",
      "sensitivity": "low"
    },
    {
      "scope": "write:files",
      "category": "files",
      "title": "Write files",
      "description": "Write files to the MP's own storage scope.",
      "sensitivity": "low"
    },
    {
      "scope": "invoke:tommy.texting.preview",
      "category": "comms",
      "title": "Preview a text message",
      "description": "Host texting door: previews one text to one team member (recipient check, segment count and cost) via tommy.texting.preview. Sends nothing and reserves nothing.",
      "sensitivity": "low"
    },
    {
      "scope": "invoke:tommy.texting.send",
      "category": "comms",
      "title": "Send a text message",
      "description": "Host texting door: queues one text to one team member via tommy.texting.send. The host checks consent, ceilings and billing, then sends and meters the text; the MP never reaches the carrier.",
      "sensitivity": "high"
    },
    {
      "scope": "invoke:tommy.texting.status",
      "category": "comms",
      "title": "Read a text message status",
      "description": "Host texting door: reads the delivery status of a text this MP queued, via tommy.texting.status.",
      "sensitivity": "low"
    },
    {
      "scope": "invoke:device_camera",
      "category": "device",
      "title": "Use camera",
      "description": "Host-mediated photo capture via tommy.device.capturePhoto. The MP receives the photo, not a camera stream.",
      "sensitivity": "high",
      "deviceCapabilityRequired": "camera"
    },
    {
      "scope": "invoke:device_camera_preview",
      "category": "device",
      "title": "Use live camera preview",
      "description": "Host-owned live camera viewfinder with on-device face DETECTION (a face count only, never identity, never a biometric template) via tommy.device.startCapturePreview / captureFromPreview / stopCapturePreview. The host owns the video element, the stream, the detection loop and the overlay; the MP receives face counts and the captured photo, never a frame, a MediaStream or face geometry. Sibling of invoke:device_camera, which is unchanged.",
      "sensitivity": "high",
      "deviceCapabilityRequired": "camera"
    },
    {
      "scope": "invoke:device_scan",
      "category": "device",
      "title": "Scan codes",
      "description": "Host-mediated QR / barcode scan via tommy.device.scanCode.",
      "sensitivity": "high",
      "deviceCapabilityRequired": "camera"
    },
    {
      "scope": "invoke:device_microphone",
      "category": "device",
      "title": "Use microphone",
      "description": "Host-mediated audio recording via tommy.device.recordAudio.",
      "sensitivity": "high",
      "deviceCapabilityRequired": "microphone"
    },
    {
      "scope": "invoke:device_geolocation",
      "category": "device",
      "title": "Use location",
      "description": "Device geolocation — one-time (getLocation) or ongoing (watchLocation). Ongoing use shows a persistent host indicator.",
      "sensitivity": "high",
      "deviceCapabilityRequired": "geolocation"
    },
    {
      "scope": "read:device_network",
      "category": "device",
      "title": "Read network status",
      "description": "Online/offline and connection type via tommy.device.network.",
      "sensitivity": "low"
    },
    {
      "scope": "invoke:device_share",
      "category": "device",
      "title": "Share content",
      "description": "Open the native share sheet via tommy.device.share.",
      "sensitivity": "medium"
    },
    {
      "scope": "invoke:device_save_image",
      "category": "device",
      "title": "Save image to gallery",
      "description": "Save an image to the device gallery via tommy.device.saveImage.",
      "sensitivity": "medium"
    },
    {
      "scope": "invoke:device_notifications",
      "category": "device",
      "title": "Send notifications",
      "description": "Post local notifications.",
      "sensitivity": "medium",
      "deviceCapabilityRequired": "notifications"
    },
    {
      "scope": "read:device_info",
      "category": "device",
      "title": "Read device info",
      "description": "Coarse device info (platform, OS version, model) via tommy.device.info.",
      "sensitivity": "low"
    },
    {
      "scope": "invoke:action_emit",
      "category": "actions",
      "title": "Emit triggers",
      "description": "Emit triggers onto the Actions bus. Required only to emit triggers declared by OTHER MPs; emitting this MP's own manifest-declared triggers needs no scope.",
      "sensitivity": "medium"
    },
    {
      "scope": "invoke:action_query",
      "category": "actions",
      "title": "Query conditions",
      "description": "Evaluate other MPs' conditions.",
      "sensitivity": "medium"
    },
    {
      "scope": "read:tenant_profile",
      "category": "platform",
      "title": "Read tenant profile",
      "description": "View the tenant's display name and coarse role tags.",
      "sensitivity": "low"
    }
  ]
};
