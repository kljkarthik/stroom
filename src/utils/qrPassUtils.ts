export async function generateQrDataUrl(value: string, width = 220): Promise<string> {
  if (!value) return '';
  const { default: QRCode } = await import('qrcode');
  return QRCode.toDataURL(value, {
    width,
    margin: 2,
    errorCorrectionLevel: 'M',
    color: {
      dark: '#141414',
      light: '#FFFDF7',
    },
  });
}

function triggerFileDownload(dataUrl: string, filename: string) {
  const link = document.createElement('a');
  link.href = dataUrl;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
}

export async function downloadEventPassPng(pass: {
  passCode: string;
  qrToken: string;
  eventTitle: string;
  eventDate: string;
  eventTime?: string;
  city: string;
  venue: string;
  attendeeName: string;
}): Promise<boolean> {
  const qrDataUrl = await generateQrDataUrl(pass.qrToken || pass.passCode, 300);
  const canvas = document.createElement('canvas');
  canvas.width = 720;
  canvas.height = 920;
  const ctx = canvas.getContext('2d');
  if (!ctx) return false;

  // Card background
  ctx.fillStyle = '#FFFDF7';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  // Top header ribbon
  ctx.fillStyle = '#141414';
  ctx.fillRect(0, 0, canvas.width, 148);
  ctx.fillStyle = '#FF5C1B';
  ctx.fillRect(0, 144, canvas.width, 6);

  ctx.fillStyle = '#FFFFFF';
  ctx.font = 'bold 34px sans-serif';
  ctx.fillText('STROOM', 42, 64);
  ctx.fillStyle = '#FF5C1B';
  ctx.font = 'bold 16px sans-serif';
  ctx.fillText('OFFICIAL DIGITAL ENTRY PASS', 42, 102);

  // Badge pill
  ctx.fillStyle = '#10B981';
  ctx.fillRect(500, 42, 178, 36);
  ctx.fillStyle = '#FFFFFF';
  ctx.font = 'bold 14px sans-serif';
  ctx.fillText('CONFIRMED SEAT', 522, 65);

  // Event info
  ctx.fillStyle = '#141414';
  ctx.font = 'bold 28px sans-serif';
  const titleLines = wrapText(ctx, pass.eventTitle || 'STROOM Experience', 636);
  let y = 205;
  for (const line of titleLines.slice(0, 2)) {
    ctx.fillText(line, 42, y);
    y += 38;
  }

  ctx.fillStyle = '#4B4B4B';
  ctx.font = '600 19px sans-serif';
  ctx.fillText(`Attendee: ${pass.attendeeName}`, 42, y + 20);
  ctx.fillText(`Schedule: ${pass.eventDate}${pass.eventTime ? ` • ${pass.eventTime}` : ''}`, 42, y + 52);
  ctx.fillText(`Venue: ${pass.venue} (${pass.city})`, 42, y + 84);

  // QR Frame
  const qrBoxTop = y + 125;
  ctx.strokeStyle = '#FF5C1B';
  ctx.lineWidth = 3;
  ctx.strokeRect(200, qrBoxTop, 320, 320);

  if (qrDataUrl) {
    const img = new Image();
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error('QR render error'));
      img.src = qrDataUrl;
    });
    ctx.drawImage(img, 215, qrBoxTop + 15, 290, 290);
  }

  // Pass Code
  ctx.fillStyle = '#141414';
  ctx.font = 'bold 26px monospace';
  ctx.textAlign = 'center';
  ctx.fillText(pass.passCode, canvas.width / 2, qrBoxTop + 368);

  ctx.fillStyle = '#6B7280';
  ctx.font = '500 15px sans-serif';
  ctx.fillText('Present this QR pass at the STROOM venue check-in desk.', canvas.width / 2, 875);

  const safeCode = (pass.passCode || 'pass').replace(/[^a-zA-Z0-9_-]/g, '');
  triggerFileDownload(canvas.toDataURL('image/png'), `stroom-pass-${safeCode}.png`);
  return true;
}

export async function downloadPassportCardPng(card: {
  displayName: string;
  memberId: string;
  homeCity?: string;
  stampsCount: number;
  badgesCount: number;
  qrValue: string;
}): Promise<boolean> {
  const qrDataUrl = await generateQrDataUrl(card.qrValue, 200);
  const canvas = document.createElement('canvas');
  canvas.width = 760;
  canvas.height = 460;
  const ctx = canvas.getContext('2d');
  if (!ctx) return false;

  ctx.fillStyle = '#141414';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  ctx.strokeStyle = '#D4AF37';
  ctx.lineWidth = 4;
  ctx.strokeRect(18, 18, canvas.width - 36, canvas.height - 36);

  ctx.fillStyle = '#FFFFFF';
  ctx.font = 'bold 30px sans-serif';
  ctx.fillText('STROOM PASSPORT', 48, 76);

  ctx.fillStyle = '#FF5C1B';
  ctx.font = 'bold 15px sans-serif';
  ctx.fillText('OFFICIAL COMMUNITY CREDENTIAL', 48, 106);

  ctx.fillStyle = '#FFFFFF';
  ctx.font = 'bold 34px sans-serif';
  ctx.fillText(card.displayName || 'STROOM Member', 48, 185);

  ctx.fillStyle = '#D4AF37';
  ctx.font = 'bold 20px monospace';
  ctx.fillText(card.memberId, 48, 225);

  ctx.fillStyle = '#D1D5DB';
  ctx.font = '600 18px sans-serif';
  ctx.fillText(`Chapter: ${card.homeCity || 'Hyderabad'}`, 48, 275);
  ctx.fillText(`Verified Stamps: ${card.stampsCount}   •   Badges: ${card.badgesCount}`, 48, 308);

  ctx.fillStyle = '#9CA3AF';
  ctx.font = 'italic 16px sans-serif';
  ctx.fillText('"Strangers Today. Stories Tomorrow."', 48, 398);

  if (qrDataUrl) {
    const img = new Image();
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error('QR render error'));
      img.src = qrDataUrl;
    });
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(510, 130, 196, 196);
    ctx.drawImage(img, 518, 138, 180, 180);
  }

  const safeId = (card.memberId || 'passport').replace(/[^a-zA-Z0-9_-]/g, '');
  triggerFileDownload(canvas.toDataURL('image/png'), `stroom-passport-${safeId}.png`);
  return true;
}

function wrapText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
  const words = text.split(/\s+/);
  const lines: string[] = [];
  let current = '';
  for (const word of words) {
    const test = current ? `${current} ${word}` : word;
    if (ctx.measureText(test).width > maxWidth && current) {
      lines.push(current);
      current = word;
    } else {
      current = test;
    }
  }
  if (current) lines.push(current);
  return lines;
}
