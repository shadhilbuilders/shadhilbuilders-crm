// Input attributes that keep the browser's own dropdown off our search fields.
//
// `autoComplete="off"` alone is not enough. Once Chrome has decided a text input
// looks like an address or email field it stops honouring "off" and offers the
// saved-address list - a black menu drawn on top of the results we just fetched.
// It decides from the field's name, its id and its placeholder, which is why the
// "name or email" placeholders were the trigger: the owner reported his personal
// Gmail sitting over the assignee list in the reassign dialog.
//
// So the fix is both halves:
//   1. keep the search text out of the heuristics - no "email" in the placeholder
//      or the field name;
//   2. mark the field as nothing the password managers or autofill care about.
//
// No `name` here on purpose. Base UI derives the input's id from `name`, so
// passing one renames the id and the field's <label for=...> stops pointing at
// its input - a broken label in exchange for a heuristic win that the placeholder
// already covers.
export const NO_AUTOFILL_INPUT_PROPS = {
  autoComplete: 'off',
  spellCheck: false,
  // Chrome / 1Password / LastPass opt-outs. Harmless where unsupported.
  'data-form-type': 'other',
  'data-lpignore': 'true',
  'data-1p-ignore': 'true',
} as const;
