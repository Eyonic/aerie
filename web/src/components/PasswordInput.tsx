import React from 'react';
import { cx } from '../lib/utils';

/** A password box with a Show/Hide word inside it, for typing long passwords on a phone. */
export const PasswordInput = React.forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement> & {
  shown: boolean; onShownChange: (shown: boolean) => void;
}>(function PasswordInput({ shown, onShownChange, className, ...input }, ref) {
  return <div className="relative">
    <input {...input} ref={ref} type={shown ? 'text' : 'password'} className={cx('input pr-16', className)}
      autoCapitalize="none" autoCorrect="off" spellCheck={false} />
    {/* Keep the focus (and the phone keyboard) in the box while toggling. */}
    <button type="button" onMouseDown={event => event.preventDefault()} onClick={() => onShownChange(!shown)}
      aria-label={shown ? 'Hide password' : 'Show password'} aria-controls={input.id}
      className="absolute inset-y-0 right-0 min-w-14 px-3 text-xs font-semibold text-slate-300 hover:text-white">{shown ? 'Hide' : 'Show'}</button>
  </div>;
});
