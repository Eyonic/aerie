// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { FullScreen, Sheet } from '../src/pages/steprace/ui';

afterEach(cleanup);
describe('StepRace modal keyboard focus', () => {
  for (const kind of ['sheet', 'fullscreen']) it(`keeps Tab inside ${kind} and restores the opener`, () => {
    const opener = document.createElement('button'); document.body.append(opener); opener.focus();
    const content = <><button>First</button><button disabled>Disabled</button><button>Last</button></>;
    const view = render(kind === 'sheet' ? <Sheet title="Details" onClose={() => {}}>{content}</Sheet> : <FullScreen label="Details" onClose={() => {}}>{content}</FullScreen>);
    const dialog = screen.getByRole('dialog', { name: 'Details' });
    const buttons = within(dialog).getAllByRole('button').filter(button => !(button as HTMLButtonElement).disabled);
    const first = buttons[0], last = buttons.at(-1)!;
    last.focus(); fireEvent.keyDown(last, { key: 'Tab' }); expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first, { key: 'Tab', shiftKey: true }); expect(document.activeElement).toBe(last);
    view.unmount(); expect(document.activeElement).toBe(opener); opener.remove();
  });
});

for (const kind of ['sheet', 'fullscreen']) for (const lost of ['disabled', 'removed']) {
  it(`${kind} traps Tab and Escape after the focused button is ${lost}`, () => {
    const close = vi.fn();
    const layer = (changed: boolean) => {
      const content = <><button>First</button>{!(changed && lost === 'removed') && <button disabled={changed}>Action</button>}<button>Last</button></>;
      return kind === 'sheet' ? <Sheet title="Details" onClose={close}>{content}</Sheet> : <FullScreen label="Details" onClose={close}>{content}</FullScreen>;
    };
    const view = render(layer(false));
    screen.getByRole('button', { name: 'Action' }).focus();
    view.rerender(layer(true));
    // Real browsers can move focus to body; jsdom retains disabled focus.
    (document.activeElement as HTMLElement).blur();
    fireEvent.keyDown(document.body, { key: 'Tab' });
    expect(screen.getByRole('dialog').contains(document.activeElement)).toBe(true);
    (document.activeElement as HTMLElement).blur();
    fireEvent.keyDown(document.body, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Last' }));
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(close).toHaveBeenCalledTimes(1);
  });
}

it('one Escape closes only the top sheet, including with focus on body', () => {
  const lower = vi.fn(), upper = vi.fn();
  function Layers() {
    const [open, setOpen] = React.useState(true);
    return <><Sheet title="Lower" onClose={lower}><button>Lower action</button></Sheet>
      {open && <Sheet title="Upper" onClose={() => { upper(); setOpen(false); }}><button>Upper action</button></Sheet>}</>;
  }
  render(<Layers />);
  (document.activeElement as HTMLElement).blur();
  fireEvent.keyDown(document.body, { key: 'Escape' });
  expect(upper).toHaveBeenCalledTimes(1);
  expect(lower).not.toHaveBeenCalled();
  expect(screen.getByRole('dialog', { name: 'Lower' })).toBeTruthy();
  fireEvent.keyDown(document.body, { key: 'Escape' });
  expect(lower).toHaveBeenCalledTimes(1);
});
