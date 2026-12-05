import React, { useRef, useState } from 'react';
import { StroomLogo } from './StroomLogo';
import { useDialogA11y } from '../../hooks/useDialogA11y';
import { Share2, MessageCircle, Globe, Mail, Phone, X } from 'lucide-react';

interface SiteFooterProps {
  onGoToDiscover?: () => void;
  onGoToCommunities?: () => void;
  onGoToAbout?: () => void;
  onGoToPartnerWithUs?: () => void;
  onGoToFaqs?: () => void;
  onGoToContact?: () => void;
}

export const SiteFooter: React.FC<SiteFooterProps> = ({
  onGoToDiscover,
  onGoToCommunities,
  onGoToAbout,
  onGoToPartnerWithUs,
  onGoToFaqs,
  onGoToContact,
}) => {
  const [policyModalType, setPolicyModalType] = useState<'privacy' | 'terms' | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);

  useDialogA11y(policyModalType !== null, dialogRef, () => setPolicyModalType(null));

  return (
    <>
      <footer className="bg-stroom-black text-white pt-16 pb-8 border-t border-stroom-borderDark relative">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 relative z-10">
          <div className="grid grid-cols-1 md:grid-cols-12 gap-8 pb-12 border-b border-stroom-borderDark">
            {/* Logo and Brand Narrative */}
            <div className="md:col-span-4 space-y-4">
              <StroomLogo variant="light" size="lg" showSubtitle={true} />
              <p className="text-xs text-stroom-cream/80 max-w-sm mt-3 leading-relaxed">
                STRANGERS ROOM (STROOM) brings people together through shared interests, activities, and real-world experiences. Strangers Today. Stories Tomorrow.
              </p>
              <div className="flex items-center gap-3 pt-2">
                <a
                  href="https://instagram.com/stroom.club"
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label="STROOM Instagram"
                  className="w-9 h-9 rounded-full bg-stone-800 hover:bg-stroom-orange flex items-center justify-center text-white transition-colors"
                  title="STROOM Instagram"
                >
                  <Share2 className="w-4 h-4" />
                </a>
                <button
                  type="button"
                  onClick={onGoToContact}
                  aria-label="Contact STROOM Support"
                  className="w-9 h-9 rounded-full bg-stone-800 hover:bg-stroom-orange flex items-center justify-center text-white transition-colors"
                  title="Contact Support"
                >
                  <MessageCircle className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  onClick={onGoToAbout}
                  aria-label="About STROOM"
                  className="w-9 h-9 rounded-full bg-stone-800 hover:bg-stroom-orange flex items-center justify-center text-white transition-colors"
                  title="About STROOM"
                >
                  <Globe className="w-4 h-4" />
                </button>
              </div>
            </div>

            {/* Public Navigation */}
            <div className="md:col-span-3 space-y-3">
              <h2 className="text-xs font-black uppercase tracking-wider text-stroom-orange">
                Explore Platform
              </h2>
              <ul className="space-y-0.5 text-xs text-stroom-cream/80 font-semibold">
                <li><button type="button" onClick={onGoToDiscover} className="inline-flex items-center min-h-[36px] py-1.5 hover:text-white transition-colors">Discover Experiences</button></li>
                <li><button type="button" onClick={onGoToCommunities} className="inline-flex items-center min-h-[36px] py-1.5 hover:text-white transition-colors">Communities</button></li>
                <li><button type="button" onClick={onGoToAbout} className="inline-flex items-center min-h-[36px] py-1.5 hover:text-white transition-colors">About STROOM</button></li>
                <li><button type="button" onClick={onGoToPartnerWithUs} className="inline-flex items-center min-h-[36px] py-1.5 hover:text-white transition-colors">Partner With Us</button></li>
                <li><button type="button" onClick={onGoToFaqs} className="inline-flex items-center min-h-[36px] py-1.5 hover:text-white transition-colors">Frequently Asked Questions</button></li>
              </ul>
            </div>

            {/* Launch City Hubs */}
            <div className="md:col-span-2 space-y-3">
              <h2 className="text-xs font-black uppercase tracking-wider text-stroom-orange">
                Launch Hubs
              </h2>
              <ul className="space-y-2 text-xs text-stroom-cream/70 font-semibold">
                <li><span className="text-white font-bold">Hyderabad</span> (Open)</li>
                <li><span className="text-white font-bold">Pune</span> (Open)</li>
                <li><span>Mumbai</span> (Coming Soon)</li>
                <li><span>Delhi</span> (Coming Soon)</li>
                <li><span>Bangalore</span> (Coming Soon)</li>
                <li><span>Kolkata</span> (Coming Soon)</li>
              </ul>
            </div>

            {/* Contact Information & Legal Links */}
            <div className="md:col-span-3 space-y-3">
              <h2 className="text-xs font-black uppercase tracking-wider text-stroom-orange">
                Contact & Support
              </h2>
              <div className="space-y-2 text-xs text-stroom-cream/70 font-medium">
                <p className="flex items-center gap-2">
                  <Mail className="w-3.5 h-3.5 text-stroom-orange shrink-0" />
                  <span>community@stroom.club</span>
                </p>
                <p className="flex items-center gap-2">
                  <Phone className="w-3.5 h-3.5 text-stroom-orange shrink-0" />
                  <span>+91 80 4920 8800 (Mon-Sat)</span>
                </p>
              </div>

              <div className="pt-3 border-t border-stone-800 flex items-center gap-3 text-xs text-stroom-cream/80">
                <button
                  type="button"
                  onClick={() => setPolicyModalType('privacy')}
                  className="inline-flex items-center min-h-[36px] py-1.5 px-1 hover:text-white hover:underline transition-colors"
                >
                  Privacy Policy
                </button>
                <span aria-hidden="true">•</span>
                <button
                  type="button"
                  onClick={() => setPolicyModalType('terms')}
                  className="inline-flex items-center min-h-[36px] py-1.5 px-1 hover:text-white hover:underline transition-colors"
                >
                  Terms & Conditions
                </button>
              </div>
            </div>
          </div>

          <div className="pt-8 flex flex-col sm:flex-row items-center justify-between text-xs text-stone-400 gap-4">
            <p>© {new Date().getFullYear()} STROOM (STRANGERS ROOM). All rights reserved.</p>
            <p className="text-stroom-orange font-bold">
              "Strangers Today. Stories Tomorrow."
            </p>
          </div>
        </div>
      </footer>

      {policyModalType === 'privacy' && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="stroom-privacy-title"
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/75 backdrop-blur-sm animate-fade-in"
        >
          <div
            ref={dialogRef}
            tabIndex={-1}
            className="relative w-full max-w-2xl bg-white rounded-3xl shadow-2xl overflow-hidden max-h-[85vh] flex flex-col"
          >
            <div className="p-6 border-b border-stroom-borderLight flex items-center justify-between bg-stroom-ivory">
              <h2 id="stroom-privacy-title" className="text-lg font-black text-stroom-black font-display">
                STROOM Privacy Policy
              </h2>
              <button
                type="button"
                aria-label="Close Privacy Policy dialog"
                onClick={() => setPolicyModalType(null)}
                className="w-8 h-8 rounded-full bg-stone-200 hover:bg-stone-300 flex items-center justify-center text-stone-700"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-6 overflow-y-auto space-y-4 text-xs text-stroom-charcoal/90 leading-relaxed font-sans">
              <p><strong>Effective Date:</strong> January 2026</p>
              <p>STROOM ("Strangers Room") is committed to safeguarding the privacy and personal security of all community participants, partners, and organizers.</p>
              <p><strong>1. Information Collection:</strong> We collect details such as your name, contact information, profile preferences, and attendance history when registering for events or joining community circles.</p>
              <p><strong>2. Use of Information:</strong> Collected data is strictly used to facilitate event check-ins, generate digital verified entry passes, match shared interest circles, and coordinate safety with venue hosts.</p>
              <p><strong>3. Photo and Media:</strong> Photographs taken during public community gatherings may be used for verified community storytelling only with member authorization.</p>
              <p><strong>4. Data Security:</strong> Passwords are encrypted with cryptographic salts. We do not sell or lease personal data to external advertisers.</p>
            </div>
          </div>
        </div>
      )}

      {policyModalType === 'terms' && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="stroom-terms-title"
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/75 backdrop-blur-sm animate-fade-in"
        >
          <div
            ref={dialogRef}
            tabIndex={-1}
            className="relative w-full max-w-2xl bg-white rounded-3xl shadow-2xl overflow-hidden max-h-[85vh] flex flex-col"
          >
            <div className="p-6 border-b border-stroom-borderLight flex items-center justify-between bg-stroom-ivory">
              <h2 id="stroom-terms-title" className="text-lg font-black text-stroom-black font-display">
                STROOM Terms of Participation
              </h2>
              <button
                type="button"
                aria-label="Close Terms dialog"
                onClick={() => setPolicyModalType(null)}
                className="w-8 h-8 rounded-full bg-stone-200 hover:bg-stone-300 flex items-center justify-center text-stone-700"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-6 overflow-y-auto space-y-4 text-xs text-stroom-charcoal/90 leading-relaxed font-sans">
              <p><strong>Community Standard:</strong> STROOM experiences are built on mutual respect, friendly collaboration, and safe, inclusive community interaction.</p>
              <p><strong>1. Code of Conduct:</strong> Harassment, discriminatory speech, uninvited physical contact, or disruptive actions will result in immediate pass revocation and permanent ban from STROOM.</p>
              <p><strong>2. Event Passes:</strong> Passes are issued individually to verified users and are non-transferable at the gate terminal scanner.</p>
              <p><strong>3. Cancellations & Seats:</strong> When cancelling an event pass, notice must be provided through the Participant Hub so released seats can be made available to members on waitlists.</p>
              <p><strong>4. Safety:</strong> Sports and outdoor activities require attendees to adhere to turf guidelines and prioritize personal safety and the safety of teammates.</p>
            </div>
          </div>
        </div>
      )}
    </>
  );
};
