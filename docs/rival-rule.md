# The rival rule

Status: draft. The five worked examples at the end are still to be filled in from development cases after Steve's hand review (Tasks 6 and 7).

This file is the rule the classify step applies to every candidate product. A candidate is judged against the idea the user typed, on the page that was opened for it, and nothing else.

## The rule

A candidate is a **direct rival** when all three are true:

1. **Same job.** It does the job the idea's user would hire the idea for.
2. **Same audience.** It is built for the same kind of user as the idea.
3. **Live and available in the chosen country.** The page loads and the product can be bought or downloaded today in that country.

A candidate that meets the first condition but not the second is a **partial rival**.

"Live and available in the chosen country" means the page loads and the product can be bought or downloaded today.

### Decision: a partial rival must also be live in the country

The rule above says only that a candidate who meets the first condition but not the second is partial. This project states one further condition as a decision: a candidate is labelled `partial` only when it has the same job, a different audience, **and** is live and available in the chosen country (condition 3). A dead, withdrawn or unavailable product is not a rival of any kind, so it is `not-relevant`.

In code (Task 15):

- `direct`: same job AND same audience AND live in the country.
- `partial`: same job AND NOT same audience AND live in the country.
- `not-relevant`: everything else (including any candidate that is not live in the country, whatever its job and audience).

This decision is pending Steve's confirmation. If it is overruled, only the `partial` condition in Task 15 changes.

## How to apply it

Follow these steps in order, for one candidate and one page.

1. Read the idea: who is the user, and what job would they hire it for? Write the job as a short verb phrase and the user as a short noun phrase.
2. Read the candidate's page. Find the sentence that says what the product does and who it is for. That sentence is the evidence. It must be copied from the page as written, not paraphrased.
3. Same job? Compare what the product does with the job from step 1. A product that does a larger job which merely includes the job does not count unless the page presents that part as a feature of the product. If the job differs, the label is `not-relevant`: stop.
4. Same audience? Compare who the page says the product is for with the user from step 1. If the page names no audience, judge by what it assumes (the words it uses, the features it leads with, what it charges for). If you cannot tell, treat the audience as different and say so in the evidence.
5. Live and available in the chosen country? The page must load, and the product must be something the user can buy, subscribe to or download today in that country. Signs against: a shut-down notice, "no longer available", a store page that does not list the country, a waiting list with no open sign-up. If the page does not settle it, treat the product as not live and say so.
6. Label it:
   - all three true: `direct`
   - same job, different audience, live in the country: `partial`
   - anything else: `not-relevant`
7. Record the three answers and the evidence sentence. For a store app, use the sentence from its store page (description, subtitle, price, listed countries), not the maker's website.
8. Note every other product the page names with a link. Use these only to discover candidates, never as evidence for a label. A comparison or "alternatives" page is written to sell something, so it never proves another product's job, audience or availability.

## Definitions

### Free (`isFree`)

`isFree` is true when the product costs nothing to use: the store price is "Free", or there is a free plan with no time limit that covers the product's main job. It is false when the price is paid, or when the free part is only a trial or a cut-down version that does not do the main job. It is absent when the page does not say.

A free app that sells in-app purchases is still free by this definition if its main job costs nothing. `isFree` drives the CROWDED rule about free rivals with many ratings, and the Free incumbent flag.

### Free tier (`freeTier`)

`freeTier` is true when a free plan or a free trial exists beside paid plans. It is shown in the report's "Free tier" column only and does not change the verdict or the flags.

`isFree` and `freeTier` are independent. A store app priced "Free" with in-app purchases can be `isFree: true` and `freeTier: false`. A tool with a free 14-day trial and paid plans is `isFree: false` and `freeTier: true`.

## Worked examples

Each example gives the idea, the candidate, the page sentence used, and the label. Every example comes from a development case. None comes from the held-back set.

### Direct

TO FILL IN from a development case after Steve's hand review (Task 6/7). Must not be a held-back case.

### Partial because of audience

TO FILL IN from a development case after Steve's hand review (Task 6/7). Must not be a held-back case.

### Not relevant

TO FILL IN from a development case after Steve's hand review (Task 6/7). Must not be a held-back case.

### Live but not in the country

TO FILL IN from a development case after Steve's hand review (Task 6/7). Must not be a held-back case.

### Store app judged by its store page

TO FILL IN from a development case after Steve's hand review (Task 6/7). Must not be a held-back case.
