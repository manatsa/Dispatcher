---
name: Build with a review crew (3)
does: one builder, then three reviewers read the change at the same time
starts: a person says what they want
done: people can use it where it runs, the check holds its rules, and every reviewer found nothing open
---
# Build with a review crew (3)

The same as building a feature, but the review is done by three reviewers at once, each a fresh session that wrote none of the change.

## 1. Build
- By: builder
- Uses: design

Build the change on its own branch, from the last commit. Then run the check once.

## 2. Try
- By: builder
- Uses: check
- Next: review, when it works from start to end
- Next: build, when something is missing or broken

Try the whole thing the way a person would. Expect to find problems here. Then run the full check, once.

## 3. Review
- By: reviewer, reviewer2, reviewer3
- Uses: design
- Next: build, when a finding breaks something
- Next: merge, when nothing is open

The three reviewers read the whole change at the same time, as on [the review page](review.md). Each names the line and a case where it fails. No style.

## 4. Merge
- By: lead
- Uses: check
- Asks: the person, when it touches something under "Ask first" in `AGENTS.md`
- Next: go live

Once, as a whole, when the check is green and no finding is open.

## 5. Go live
- By: lead
- Uses: hosting
- Asks: the person, when it can't be undone, costs money, or touches something under "Ask first" in `AGENTS.md`
- Next: build, when it doesn't work there
- Next: end, when it was seen working

Know how to go back before you start. A project that puts nothing live is done here.
