# Build plan · version 2

Deliver a verified product\.

Execution: direct task plan.

Review this document before starting planned work. Publication requires separate approval.

## Requirements

- **REQ\-1**: The product works\.

## Planned tasks

### implement\-ui (implement\-ui)

Complete implement\-ui\.

Agent: frontend · Role: frontend · Repository: example/ui

This task needs Frontend Agent expertise for frontend work\.

Dependencies: None

Requirements: REQ\-1 · Required

Acceptance criteria:

- implement\-ui is verified\.

Checks: None declared

Included paths: README\.md

Excluded paths: None

### review (review)

Complete review\.

Agent: reviewer · Role: review · Repository: example/ui

This task needs Security / Code Quality Agent expertise for review work\.

Dependencies: implement\-ui

Requirements: REQ\-1 · Required

Acceptance criteria:

- review is verified\.

Checks: None declared

Included paths: README\.md

Excluded paths: None

### validate (validate)

Complete validate\.

Agent: validator · Role: validation · Repository: example/ui

This task needs Validation / Checking Agent expertise for validation work\.

Dependencies: review

Requirements: REQ\-1 · Optional

Acceptance criteria:

- validate is verified\.

Checks: None declared

Included paths: README\.md

Excluded paths: None

### deliver (deliver)

Complete deliver\.

Agent: delivery · Role: delivery · Repository: example/ui

This task needs GitHub Finalization Agent expertise for delivery work\.

Dependencies: validation\-2

Requirements: REQ\-1 · Required

Acceptance criteria:

- deliver is verified\.

Checks: None declared

Included paths: README\.md

Excluded paths: None

### Resolve review findings: implement\-ui (correction\-dab0670cb97b\-1)

Correct the accepted frontend deliverable from task implement\-ui\. Follow the linked review findings and keep all changes inside this task’s original scope\.

Agent: frontend · Role: frontend · Repository: example/ui

Dependencies: review

Requirements: REQ\-1 · Required

Acceptance criteria:

- implement\-ui is verified\.

Checks: None declared

Included paths: README\.md

Excluded paths: None

### Independently review corrections \(plan 2\) (review\-2)

Review the updated implementation after correction tasks from plan 1\. Confirm each linked finding is fixed, all requirements still hold, and no new defect was introduced\. Do not change repository files\.

Agent: reviewer · Role: review · Repository: example/ui

This task needs Security / Code Quality Agent expertise for review work\.

Dependencies: correction\-dab0670cb97b\-1

Requirements: REQ\-1 · Required

Acceptance criteria:

- review is verified\.

Checks: None declared

Included paths: README\.md

Excluded paths: None

### Revalidate corrected implementation \(plan 2\) (validation\-2)

Repeat the configured integration validation after independent review of the correction tasks\.

Agent: validator · Role: validation · Repository: example/ui

This task needs Validation / Checking Agent expertise for validation work\.

Dependencies: review\-2

Requirements: REQ\-1 · Required

Acceptance criteria:

- validate is verified\.

Checks: None declared

Included paths: README\.md

Excluded paths: None

