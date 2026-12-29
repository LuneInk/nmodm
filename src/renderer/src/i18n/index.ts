import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'

import zhCommon from './locales/zh_CN/common.json'
import zhConfigPage from './locales/zh_CN/config_page.json'
import zhWelcomePage from './locales/zh_CN/welcome_page.json'
import zhLanGamingPage from './locales/zh_CN/lan_gaming_page.json'
import zhVirtualLanPage from './locales/zh_CN/virtual_lan_page.json'
import zhMiscPage from './locales/zh_CN/misc_page.json'
import zhModsPage from './locales/zh_CN/mods_page.json'
import zhMe3Page from './locales/zh_CN/me3_page.json'
import zhQuickLaunchPage from './locales/zh_CN/quick_launch_page.json'
import zhSidebar from './locales/zh_CN/sidebar.json'
import zhProfilesPage from './locales/zh_CN/profiles_page.json'

import enCommon from './locales/en_US/common.json'
import enConfigPage from './locales/en_US/config_page.json'
import enWelcomePage from './locales/en_US/welcome_page.json'
import enLanGamingPage from './locales/en_US/lan_gaming_page.json'
import enVirtualLanPage from './locales/en_US/virtual_lan_page.json'
import enMiscPage from './locales/en_US/misc_page.json'
import enModsPage from './locales/en_US/mods_page.json'
import enMe3Page from './locales/en_US/me3_page.json'
import enQuickLaunchPage from './locales/en_US/quick_launch_page.json'
import enSidebar from './locales/en_US/sidebar.json'
import enProfilesPage from './locales/en_US/profiles_page.json'

import zhDesk from './locales/zh_CN/desk.json'
import enDesk from './locales/en_US/desk.json'

const resources = {
  zh_CN: {
    desk: zhDesk,
    common: zhCommon,
    config_page: zhConfigPage,
    welcome_page: zhWelcomePage,
    lan_gaming_page: zhLanGamingPage,
    virtual_lan_page: zhVirtualLanPage,
    misc_page: zhMiscPage,
    mods_page: zhModsPage,
    me3_page: zhMe3Page,
    quick_launch_page: zhQuickLaunchPage,
    sidebar: zhSidebar,
    profiles_page: zhProfilesPage,
  },
  en_US: {
    desk: enDesk,
    common: enCommon,
    config_page: enConfigPage,
    welcome_page: enWelcomePage,
    lan_gaming_page: enLanGamingPage,
    virtual_lan_page: enVirtualLanPage,
    misc_page: enMiscPage,
    mods_page: enModsPage,
    me3_page: enMe3Page,
    quick_launch_page: enQuickLaunchPage,
    sidebar: enSidebar,
    profiles_page: enProfilesPage,
  },
}

const namespaces = [
  'desk',
  'common',
  'config_page',
  'welcome_page',
  'lan_gaming_page',
  'virtual_lan_page',
  'misc_page',
  'mods_page',
  'me3_page',
  'quick_launch_page',
  'sidebar',
  'profiles_page',
]

i18n
  .use(initReactI18next)
  .init({
    resources,
    lng: 'zh_CN',
    fallbackLng: 'zh_CN',
    ns: namespaces,
    defaultNS: 'common',
    interpolation: {
      escapeValue: false,
    },
  })

export default i18n
