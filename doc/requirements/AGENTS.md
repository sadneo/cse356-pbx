# Project Requirements

This directory contains the required project specification published on the course website.

## Corrections/Addenda

- Each user only belongs to one domain. When a user signs up, they are created as the "admin" user
  in their business account. The admin can create other "member" users inside their business.
  Non-admin users cannot create accounts directly.
- A single SIP domain is used for AORs across all tenants. SIP usernames are globally unique. The
  tenant context for a given SIP address is injected from the database.
- Calls between users in the same tenant are routed directly, with no dialplan features.
