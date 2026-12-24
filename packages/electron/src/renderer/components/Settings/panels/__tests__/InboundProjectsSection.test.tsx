// @vitest-environment jsdom
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { InboundProjectsSection } from '../InboundProjectsSection';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('selects a central project and grants it only the picked target, independent of the open settings project', async () => {
  const invoke = vi.fn(async (channel: string) => channel === 'get-recent-workspaces'
    ? [{ path: '/ws/this', name: 'this' }, { path: '/ws/listed', name: 'listed' }, { path: '/ws/website', name: 'website' }]
    : undefined);
  vi.stubGlobal('electronAPI', { invoke });
  const onChanged = vi.fn(async () => {});
  render(<InboundProjectsSection workspacePath="/ws/this" orchestration={{ project: '/ws/this', targets: ['/ws/listed'] }} onChanged={onChanged} onError={vi.fn()} />);

  const picker = await screen.findByRole('combobox', { name: 'Add a delegation target' });
  await waitFor(() => expect([...picker.querySelectorAll('option')].map(o => o.value)).toEqual(['', '/ws/website']));
  fireEvent.change(picker, { target: { value: '/ws/website' } });
  await waitFor(() => expect(onChanged).toHaveBeenCalledWith('add'));
  expect(invoke).toHaveBeenCalledWith('permissions:addInboundProject', '/ws/website', '/ws/this');

  fireEvent.click(screen.getByRole('button', { name: 'Remove listed' }));
  await waitFor(() => expect(onChanged).toHaveBeenCalledWith('remove'));
  expect(invoke).toHaveBeenCalledWith('permissions:removeInboundProject', '/ws/listed', '/ws/this');
  fireEvent.change(screen.getByRole('combobox', { name: 'Orchestration project' }), { target: { value: '/ws/website' } });
  await waitFor(() => expect(onChanged).toHaveBeenCalledWith('select'));
  expect(invoke).toHaveBeenCalledWith('permissions:setOrchestrationProject', '/ws/website');
});
