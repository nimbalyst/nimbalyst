// @vitest-environment jsdom
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { InboundProjectsSection } from '../InboundProjectsSection';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

// The grant is stored on the project being configured. Swapping the two paths
// would open the other project instead, and look the same in this panel.
it('lets the picked project ask the one being configured, and offers neither itself nor a listed project', async () => {
  const invoke = vi.fn(async (channel: string) => channel === 'get-recent-workspaces'
    ? [{ path: '/ws/this', name: 'this' }, { path: '/ws/listed', name: 'listed' }, { path: '/ws/website', name: 'website' }]
    : undefined);
  vi.stubGlobal('electronAPI', { invoke });
  const onChanged = vi.fn(async () => {});
  render(<InboundProjectsSection workspacePath="/ws/this" projects={['/ws/listed']} onChanged={onChanged} onError={vi.fn()} />);

  const picker = await screen.findByRole('combobox');
  await waitFor(() => expect([...picker.querySelectorAll('option')].map(o => o.value)).toEqual(['', '/ws/website']));
  fireEvent.change(picker, { target: { value: '/ws/website' } });
  await waitFor(() => expect(onChanged).toHaveBeenCalledWith('add'));
  expect(invoke).toHaveBeenCalledWith('permissions:addInboundProject', '/ws/this', '/ws/website');

  fireEvent.click(screen.getByRole('button', { name: 'Remove listed' }));
  await waitFor(() => expect(onChanged).toHaveBeenCalledWith('remove'));
  expect(invoke).toHaveBeenCalledWith('permissions:removeInboundProject', '/ws/this', '/ws/listed');
});
