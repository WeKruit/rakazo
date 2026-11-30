# E46 · Ranking people by the available evidence

Two rounds in the frozen November 30 Sonnet and Exa feedback journey exposed different versions of the same ordering problem. The six-person round placed a candidate with partial Seattle evidence first. The following ten-person round placed two people with partial production Spark/Kafka evidence ahead of people who had strong evidence for every recorded requirement. Both were original role-chat messages in the product database. The six-person message was sequence 9 and the ten-person message was sequence 16.

The revised product placed all full matches first for both rounds. It retained every person, every search grade and the specific requirement that was only partly supported. The database and public message assigned the same person to every number.

| Original public round | Original judgments | Revised public order, using the original positions | Specific evidence retained |
| --- | --- | --- | --- |
| 6 people, 4 requirements each | 1 full match and 5 with partial evidence. Search grades were 4 Strong and 2 Promising. | 2, 1, 3, 4, 5, 6 | Partial evidence for Seattle appears at revised positions 2, 4 and 5. Partial production Spark/Kafka evidence appears at positions 3, 4 and 6. One person has both. |
| 10 people, 5 requirements each | 8 full matches and 2 with partial evidence. Search grades were 6 Strong and 4 Promising. | 1, 2, 3, 5, 6, 7, 8, 10, 4, 9 | Revised positions 9 and 10 retain the exact statement “partly: Spark and Kafka in production.” |

Each replay used a separate account, PostgreSQL database, normal public recruiting API, independent Graphile worker and the installed Claude Agent SDK. The original provider responses contained nine and twelve profiles, respectively. The same six and ten candidate keys selected in the original product round went through the normal calibration tool. The stored historical requirement judgments were loaded as the judge fixture on those keys. The updated product computed the order, saved the round and published the recruiter’s list. This tested the selection display and durable numbering against actual past decisions. It did not run a new paid search or reassess the candidates.

The comparison checked all 74 saved requirement judgments across the two rounds, the original search grades, exact profile keys, candidate names in the rendered rows, gaps shown under each person and continuous numbering. New participants and reordered ties were checked against the frozen source. No outbound or calendar actions were involved.

The private evidence is in `/tmp/rakazo-e46-audit`. Use `python3 /tmp/rakazo-e46-audit/verify.py` to recheck the frozen database and both fresh product runs without calling a provider. Each replay’s stored round and public thread snapshot are in `run/out-003.json` and `run/out-004.json` under `/tmp/rakazo-e46-middle` and `/tmp/rakazo-e46-suite`. Raw profiles and evidence passages stay outside the repository.
