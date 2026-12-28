# Athena: shared houses

Agreed 28 December 2026. Screens were mocked up and approved. Nothing here is built yet.
This replaces the household model in SPEC-people.md.

## The model

* A **house** is who is in it. A **room** is what is inside it.
* Everyone has **My House**. It is private and can never be shared.
* Anyone can make more houses (household, friends on a trip, a shared project).
* Everyone in a house sees everything in it.
* People are invited to a whole house, never to a single room.
* Members add, edit and tick. Only the maker invites and removes.
* Today shows a shared task only if it was given to you or you picked it up.
* Calendars are never shared.
* Nothing moves from My House unless it is ticked. It moves, it is not copied.
* "Areas" and "rooms" become one word: rooms.

## Proposed defaults, open to change

* A maker who wants to leave first hands the house to another member, or closes it.
* Someone who leaves or is removed: their items stay, their tasks go back to "anyone".
* Ask Athena sees shared tasks given to you, never shared notes.
* Invitations: the maker types an email, then sends the person the link themselves.
  The invitation appears when they sign in with that address. No email service needed.

## How it is stored

My House stays exactly as it is today: one JSON blob in `dashboards`. No migration.

A shared house cannot work that way. A write replaces the whole blob, and a stale
write raises the "another device has written" question. With several people that
would happen constantly. So shared houses are stored **one row per item**.

    houses         id, name, rooms (jsonb), made_by, created_at
    house_members  house_id, user_id, display_name, colour, joined_at
    house_invites  id, house_id, email, invited_by, created_at, expires_at
    house_items    house_id, id, kind, data (jsonb), updated_at, updated_by, deleted_at

* Row level security: a house and its items are visible to members only.
  Membership is checked through one security definer function, which avoids
  policies that recurse into themselves.
* Joining goes through a function that checks the signed in email against the
  invitation. Nobody can insert themselves into `house_members` directly.
* Two people editing different items never collide. The same item: last write wins.
* Deleting sets `deleted_at`, so undo and recovery work.
* Refresh the same way as today: on focus, on reconnect and every minute.
* Photos need a second storage rule, keyed by house id rather than user id.
* The offline copy of a shared house is cleared on sign out, leaving or removal.

## Stages

Each stage is built on a branch, shown in pictures, and goes live only on a yes.

### 1. Foundations (nothing changes on screen)
* `houses.sql`: the four tables, rules and functions. Run once in Supabase.
* `houses-check.sql`: makes pretend users inside a transaction, proves a stranger
  sees and changes nothing, then rolls back.
* Daily limit per person on Ask Athena.
* Check: who can sign up, and whether sign in email reaches a new address.

### 2. Make, invite, join, switch
* House name at the top of each screen, house list, new house, invitation card.
* Leave, remove, rename, close.
* Areas renamed to rooms.
* Proof: two real logins join the same house.

### 3. Shared tasks and notes
* Add, tick, edit, "I'll do it", give to someone.
* Given tasks appear on your Today with the house name.
* Bring across tasks and notes: write to the house, confirm it saved, then remove
  from My House.
* This is the first version worth using day to day.

### 4. Shared rooms
* Family and Countdowns, then Meals, then Travel (a trip with friends).
* Bring across for each.

### 5. Finishing
* Notification when someone gives you a task.
* Photos in shared houses.
* Ask Athena and shared tasks.
* Shelf and Vision board in shared houses, if wanted.

## Before selling (separate from sharing)

* A hosting plan that allows commercial use.
* Payments, privacy policy, terms, a way to delete an account.
* Check the name Athena is free to use for a product.
