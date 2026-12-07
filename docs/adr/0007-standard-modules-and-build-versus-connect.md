# 0007. Standard modules, and what we build versus connect

- Status: accepted
- Date: 2026-12-06

## Context

Almost every business needs a CRM, accounting, work tracking and a knowledge base. Per-seat tools charge for every person, and agents would need seats too. Commodity services such as payments, email and documents are cheap to use and costly to rebuild.

## Decision

CRM, ERP, Work and Knowledge ship as standard modules in every userspace and can be replaced. We build the subset of per-seat coordination tools that is actually needed. We connect to networks, banks, tax authorities, commodity services and craft tools.

## Consequences

- A connector can disappear without losing records. Only that way in or out closes.
- Each built feature is justified by a real use.
