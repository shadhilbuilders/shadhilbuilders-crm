'use client';

// AppCombobox - the app's Combobox, with the browser's own dropdown switched off.
//
// Every searchable picker in this app is a remote-search combobox: you type, we
// fetch, we show the matches. Chrome does not know that. When it decides a text
// input looks like an address or email field it stops honouring
// `autocomplete="off"` and draws its saved-address list on top of the results -
// the owner's personal Gmail sitting over the assignee list in the reassign
// dialog, and the same thing waiting to happen in every other picker.
//
// Fixing that one call site at a time guarantees the next combobox someone adds
// gets it too, so the guard lives here. `inputProps` covers the single-value
// combobox, `chipsInputProps` the multi-select one: they are different DOM
// inputs inside the library, and the one with the caret is the one Chrome reads.
//
// The generics are forwarded rather than flattened. Typing `props` as
// ComponentProps<typeof Combobox> collapses TValue to its default, which turns
// every `onValueChange` value into a union and breaks call sites that relied on
// inference from `options`.
//
// Rendered as an element, not called as a function: the library exports it
// wrapped, so invoking it directly throws "Combobox is not a function".
//
// Callers can still override any of it - their props win.
import { Combobox as LibraryCombobox } from '@paalstack/react-ui';

import { NO_AUTOFILL_INPUT_PROPS } from '@/lib/no-autofill';

// Shape of an option object, spelled out because the library does not export
// its `ComboboxValueType` alias.
type ComboboxValueType = string | number | { value: string; label: string };

type LibraryComboboxProps<
  TValue extends ComboboxValueType,
  Multiple extends boolean | undefined,
> = Parameters<typeof LibraryCombobox<TValue, Multiple>>[0];

export function Combobox<
  TValue extends ComboboxValueType,
  Multiple extends boolean | undefined = false,
>(props: LibraryComboboxProps<TValue, Multiple>): React.ReactElement | null {
  return (
    <LibraryCombobox<TValue, Multiple>
      {...props}
      inputProps={{ ...NO_AUTOFILL_INPUT_PROPS, ...props.inputProps }}
      chipsInputProps={{ ...NO_AUTOFILL_INPUT_PROPS, ...props.chipsInputProps }}
    />
  );
}
