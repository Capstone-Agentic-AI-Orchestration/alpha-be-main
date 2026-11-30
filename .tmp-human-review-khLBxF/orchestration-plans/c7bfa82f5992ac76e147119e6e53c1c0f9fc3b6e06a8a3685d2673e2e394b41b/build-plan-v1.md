# Build plan · version 1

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

Requirements: REQ\-1 · Required

Acceptance criteria:

- validate is verified\.

Checks: None declared

Included paths: README\.md

Excluded paths: None

### deliver (deliver)

Complete deliver\.

Agent: delivery · Role: delivery · Repository: example/ui

This task needs GitHub Finalization Agent expertise for delivery work\.

Dependencies: validate

Requirements: REQ\-1 · Required

Acceptance criteria:

- deliver is verified\.

Checks: None declared

Included paths: README\.md

Excluded paths: None

