import React from 'react';
import { Home, Compass, Building2, Users, User } from 'lucide-react';
import { ActiveTab } from './Navbar';
import { useAuth } from '../../context/AuthContext';
import { isUploadedPhoto } from '../../utils/avatarUtils';

interface BottomNavProps {
  currentTab: ActiveTab;
  onSelectTab: (tab: ActiveTab) => void;
  onTriggerQuiz?: () => void;
  onOpenAuth?: () => void;
}

export const BottomNav: React.FC<BottomNavProps> = ({
  currentTab,
  onSelectTab,
  onOpenAuth,
}) => {
  const { user, isAuthenticated } = useAuth();

  const handleProfileClick = () => {
    if (isAuthenticated) {
      onSelectTab('participant');
    } else if (onOpenAuth) {
      onOpenAuth();
    } else {
      onSelectTab('participant');
    }
  };

  return (
    <nav
      aria-label="Mobile Navigation"
      className="fixed bottom-0 inset-x-0 z-40 xl:hidden border-t px-1 py-1 flex items-center justify-around transition-colors bg-white/95 border-stroom-borderLight text-stroom-black backdrop-blur-lg shadow-lg"
    >
      {/* 1. Home */}
      <button
        type="button"
        onClick={() => onSelectTab('landing')}
        className={`flex flex-col items-center py-1.5 px-2 rounded-xl text-[10px] font-extrabold transition-colors min-w-[56px] ${
          currentTab === 'landing' ? 'text-stroom-orange' : 'text-stone-400 hover:text-stroom-black'
        }`}
      >
        <Home className="w-4 h-4 mb-0.5" />
        <span>Home</span>
      </button>

      {/* 2. Discover */}
      <button
        type="button"
        onClick={() => onSelectTab('discover')}
        className={`flex flex-col items-center py-1.5 px-2 rounded-xl text-[10px] font-extrabold transition-colors min-w-[56px] ${
          currentTab === 'discover' ? 'text-stroom-orange' : 'text-stone-400 hover:text-stroom-black'
        }`}
      >
        <Compass className="w-4 h-4 mb-0.5" />
        <span>Discover</span>
      </button>

      {/* 3. Communities */}
      <button
        type="button"
        onClick={() => onSelectTab('communities')}
        className={`flex flex-col items-center py-1.5 px-2 rounded-xl text-[10px] font-extrabold transition-colors min-w-[56px] ${
          currentTab === 'communities' || currentTab === 'community_details'
            ? 'text-stroom-orange'
            : 'text-stone-400 hover:text-stroom-black'
        }`}
      >
        <Users className="w-4 h-4 mb-0.5" />
        <span>Communities</span>
      </button>

      {/* 4. Partner */}
      <button
        type="button"
        onClick={() => onSelectTab('partner_with_us')}
        className={`flex flex-col items-center py-1.5 px-2 rounded-xl text-[10px] font-extrabold transition-colors min-w-[56px] ${
          currentTab === 'partner_with_us' ? 'text-stroom-orange' : 'text-stone-400 hover:text-stroom-black'
        }`}
      >
        <Building2 className="w-4 h-4 mb-0.5" />
        <span>Partner</span>
      </button>

      {/* 5. Profile */}
      <button
        type="button"
        onClick={handleProfileClick}
        className={`flex flex-col items-center py-1.5 px-2 rounded-xl text-[10px] font-extrabold transition-colors min-w-[56px] ${
          currentTab === 'participant' ? 'text-stroom-orange' : 'text-stone-400 hover:text-stroom-black'
        }`}
      >
        {isAuthenticated && isUploadedPhoto(user?.avatar_url) ? (
          <img
            src={user!.avatar_url!}
            alt={user?.full_name || 'Profile'}
            className={`w-4 h-4 mb-0.5 rounded-full object-cover border ${
              currentTab === 'participant' ? 'border-stroom-orange' : 'border-stone-300'
            }`}
          />
        ) : (
          <div className="w-4 h-4 mb-0.5 rounded-full bg-stone-900 text-stone-300 flex items-center justify-center">
            <User className="w-2.5 h-2.5" />
          </div>
        )}
        <span>Profile</span>
      </button>
    </nav>
  );
};
export default BottomNav;
