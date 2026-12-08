import { api, transfer, errorText } from './api.js';

const $ = id => document.getElementById(id);

export function createFiles({ notify, unauthorized }) {
  const queue = $('file-queue');
  const input = $('files');
  const preview = $('preview');
  const previewContent = $('preview-content');
  let entries = [];
  let maxBytes = 0;
  let enabled = true;
  let recorder;
  let recordingStart = false;
  let generation = 0;
  const downloads = new Set();

  function disposePreview() {
    const media = previewContent.querySelector('audio,video');
    if (media) { media.removeAttribute('src'); media.load(); }
    previewContent.replaceChildren();
  }

  function setEnabled(value) {
    enabled = value;
    $('add-files').disabled = !value;
    $('record').disabled = !value;
    if (!value && recorder?.state === 'recording') recorder.stop();
  }

  function add(files) {
    if (!enabled || !files?.length) return;
    for (const file of files) {
      if (entries.length >= 8) { notify('Attach up to eight files per message.'); break; }
      if (!file.size || file.size > maxBytes) {
        notify('Choose a nonempty file within the size limit.');
        continue;
      }
      const row = document.createElement('div');
      row.className = 'queued-file';
      const name = document.createElement('span');
      name.textContent = file.name;
      name.dir = 'auto';
      const caption = document.createElement('input');
      caption.placeholder = 'Caption';
      caption.setAttribute('aria-label', `Caption for ${file.name}`);
      caption.maxLength = 1000;
      const progress = document.createElement('progress');
      progress.max = 100;
      progress.hidden = true;
      progress.setAttribute('aria-label', 'Upload progress');
      const cancel = document.createElement('button');
      cancel.type = 'button';
      cancel.className = 'quiet';
      cancel.textContent = 'Remove';
      cancel.setAttribute('aria-label', `Remove ${file.name}`);
      const entry = { file, row, caption, progress, cancel, uploaded: null, controller: null };
      cancel.addEventListener('click', () => remove(entry));
      row.append(name, caption, progress, cancel);
      queue.append(row);
      entries.push(entry);
    }
    queue.hidden = !entries.length;
    input.value = '';
  }

  function remove(entry, expire = true) {
    entry.controller?.abort();
    entries = entries.filter(item => item !== entry);
    entry.row.remove();
    queue.hidden = !entries.length;
    if (expire && entry.uploaded) api(`/attachments/${entry.uploaded.id}`, { method: 'DELETE' }).catch(() => {});
  }

  async function prepare() {
    const batch = [...entries];
    for (const entry of batch) {
      if (!entries.includes(entry) || entry.uploaded) continue;
      const controller = new AbortController();
      entry.controller = controller;
      entry.progress.hidden = false;
      entry.progress.removeAttribute('value');
      entry.caption.disabled = true;
      entry.cancel.textContent = 'Cancel';
      try {
        const uploaded = await transfer('/attachments', {
          body: entry.file, signal: controller.signal,
          metadata: { name: entry.file.name, media_type: entry.file.type, caption: entry.caption.value },
          progress: value => { if (value !== null) entry.progress.value = value; },
        });
        entry.uploaded = uploaded;
        entry.progress.value = 100;
      } catch (error) {
        entry.caption.disabled = false;
        entry.progress.hidden = true;
        if (error.name !== 'AbortError') throw error;
      } finally {
        entry.controller = null;
        entry.cancel.textContent = 'Remove';
      }
    }
    const prepared = batch.filter(entry => entries.includes(entry) && entry.uploaded);
    return {
      attachments: prepared.map(entry => entry.uploaded),
      consume: () => prepared.forEach(entry => remove(entry, false)),
    };
  }

  async function open(file, asPreview, button) {
    const controller = new AbortController();
    downloads.add(controller);
    const label = button.textContent;
    button.textContent = 'Cancel request';
    const cancelTransfer = () => controller.abort();
    button.addEventListener('click', cancelTransfer);
    button.dataset.busy = 'true';
    try {
      const url = `/api/messaging/attachments/${file.id}`;
      const response = await fetch(url, { method: 'HEAD', cache: 'no-store', signal: controller.signal });
      if (!response.ok) {
        const error = new Error('file_request_failed');
        error.status = response.status;
        throw error;
      }
      const type = asPreview && response.headers.get('X-Preview-Type');
      if (!type) {
        const link = document.createElement('a');
        link.href = url;
        link.download = file.name;
        document.body.append(link);
        link.click();
        link.remove();
      } else {
        disposePreview();
        const element = document.createElement(type.startsWith('image/') ? 'img' : type.split('/')[0]);
        element.src = `${url}?preview=1`;
        element.alt = file.name;
        if (element.tagName !== 'IMG') element.controls = true;
        element.addEventListener('error', () => notify('Could not preview this attachment. Download the original to retry.'), { once: true });
        previewContent.append(element);
        $('preview-name').textContent = file.name;
        $('fullscreen').hidden = !previewContent.requestFullscreen;
        if (!preview.open) preview.showModal();
      }
    } catch (error) {
      if (error.status === 401) unauthorized();
      else if (error.name !== 'AbortError') notify(errorText(error, 'Download failed. Select the file to retry.'));
    } finally {
      downloads.delete(controller);
      button.removeEventListener('click', cancelTransfer);
      delete button.dataset.busy;
      button.textContent = label;
    }
  }

  function reset() {
    generation++;
    if (recorder?.state === 'recording') recorder.stop();
    recordingStart = false;
    $('record').textContent = 'Record';
    for (const entry of [...entries]) remove(entry, false);
    for (const controller of downloads) controller.abort();
    if (preview.open) preview.close();
    disposePreview();
  }

  $('add-files').addEventListener('click', () => input.click());
  input.addEventListener('change', () => add(input.files));
  $('compose').addEventListener('dragover', event => {
    if (event.dataTransfer.types.includes('Files') && enabled) {
      event.preventDefault();
      $('compose').classList.add('dragging');
    }
  });
  $('compose').addEventListener('dragleave', event => {
    if (!$('compose').contains(event.relatedTarget)) $('compose').classList.remove('dragging');
  });
  $('compose').addEventListener('drop', event => {
    if (!event.dataTransfer.files.length) return;
    event.preventDefault();
    $('compose').classList.remove('dragging');
    add(event.dataTransfer.files);
  });
  $('body').addEventListener('paste', event => {
    if (event.clipboardData.files.length && enabled) add(event.clipboardData.files);
  });
  $('fullscreen').addEventListener('click', () => previewContent.requestFullscreen?.().catch(() => {}));
  preview.addEventListener('close', disposePreview);
  $('record').addEventListener('click', async () => {
    if (recorder?.state === 'recording') { recorder.stop(); return; }
    if (recordingStart || !enabled) return;
    if (!globalThis.MediaRecorder || !navigator.mediaDevices?.getUserMedia) { notify('Voice recording is unavailable in this browser.'); return; }
    recordingStart = true;
    const run = generation;
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (run !== generation || !enabled) { stream.getTracks().forEach(track => track.stop()); return; }
      const recording = new MediaRecorder(stream);
      recorder = recording;
      const chunks = [];
      let total = 0;
      recording.ondataavailable = ({ data }) => {
        total += data.size;
        if (total <= maxBytes) chunks.push(data);
        else recording.state === 'recording' && recording.stop();
      };
      recording.onstop = () => {
        stream.getTracks().forEach(track => track.stop());
        if (recorder === recording) recorder = null;
        $('record').textContent = 'Record';
        if (run !== generation || !enabled) return;
        if (total > maxBytes) { notify('The recording exceeded the file size limit.'); return; }
        const type = recording.mimeType.split(';')[0];
        const extension = ({ 'audio/ogg': 'ogg', 'audio/mp4': 'm4a', 'audio/webm': 'webm' })[type] || 'webm';
        add([new File(chunks, `Voice message.${extension}`, { type })]);
      };
      recording.start(250);
      $('record').textContent = 'Stop recording';
    } catch {
      stream?.getTracks().forEach(track => track.stop());
      notify('Could not start recording. Check microphone access.');
    } finally { recordingStart = false; }
  });

  return { setLimit: limit => { maxBytes = limit; }, setEnabled, prepare, open, reset };
}
