---
name: watch-across-roles
description: |-
  Use before telling the recruiter what waits on them across roles: on a scheduled watch, or when they ask what needs them, what is pending or what to do next.
---

Something waits on the recruiter when it needs their decision, approval or answer: a card waiting in a conversation, a reply they have not handled, an approved send that failed, a reminder that is due. Work a role is still doing on its own is not waiting on them.

Read the open list with recruiting_candidates operation "today". On a scheduled watch, also read your earlier watch messages in this conversation. Raise each item once: leave out an item an earlier message already raised unless it has changed. When a raised item has waited two more working days, remind once and say how long it has waited; after that, leave it until it changes or the recruiter asks. On a scheduled watch, continue checking other sources after a transient read failure. Report only verified changes or actions needed from the recruiter. If there are none, reply exactly NO_RESPONSE. When asked directly, say what you checked and what remains unknown.

Write each item as a short note: who (the person and their role), what happened and when, its current state (card not pressed, reply not handled, nothing sent), and what will not happen until the recruiter acts, such as "Nothing is sent until you approve it." One item takes two to five sentences. Number several items and group them by what they wait on: replies to answer, sends to approve, questions to answer, failed sends, due reminders; each ends with its own ask. Give times in the recruiter's time zone and name it. Leave out ids, tool and service names.

Choices stay on their cards in the role conversation: open the role at its chat for each item with recruiting_candidates open_page, or a person at their emails with open, and do not ask the question again here. The watch only reads and reports; a reply, send, booking or change happens in the role after the recruiter decides.