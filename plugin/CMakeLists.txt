set(TS3SDK_DIR "${CMAKE_CURRENT_SOURCE_DIR}/../third_party/ts3sdk" CACHE PATH "TeamSpeak 3 plugin SDK path")
if(NOT EXISTS "${TS3SDK_DIR}/include/ts3_functions.h" AND EXISTS "${CMAKE_CURRENT_SOURCE_DIR}/../third_party/ts3sdk/include/ts3_functions.h")
    set(TS3SDK_DIR "${CMAKE_CURRENT_SOURCE_DIR}/../third_party/ts3sdk")
endif()
if(NOT EXISTS "${TS3SDK_DIR}/include/ts3_functions.h")
    message(FATAL_ERROR "未找到 TeamSpeak 3 插件 SDK：${TS3SDK_DIR}\n"
        "在仓库根目录执行：git clone https://github.com/teamspeak/ts3client-pluginsdk third_party/ts3sdk\n"
        "然后重新配置：cmake -S . -B build -G Ninja -DCMAKE_BUILD_TYPE=Release")
endif()

if(WIN32)
    add_library(TS3ScreenShare_win64 SHARED
        src/plugin.c
        src/util.c
        src/pipe_bridge.c
        src/sig_proto.c
    )

    target_include_directories(TS3ScreenShare_win64 PRIVATE
        "${CMAKE_CURRENT_SOURCE_DIR}/src"
        "${TS3SDK_DIR}/include"
    )

    target_compile_features(TS3ScreenShare_win64 PRIVATE c_std_11)
    target_compile_definitions(TS3ScreenShare_win64 PRIVATE TS3SS_VERSION="${PROJECT_VERSION}")

    if(MSVC)
        target_compile_options(TS3ScreenShare_win64 PRIVATE /W3 /utf-8)
        target_link_libraries(TS3ScreenShare_win64 PRIVATE advapi32 bcrypt shell32)
    else()
        target_compile_options(TS3ScreenShare_win64 PRIVATE -Wall -Wextra -Wno-unused-parameter -Wno-unused-function -O2)
        target_link_options(TS3ScreenShare_win64 PRIVATE -static-libgcc)
        target_link_libraries(TS3ScreenShare_win64 PRIVATE advapi32 bcrypt shell32)
        # 版本资源由 scripts/build.ps1 先用 windres 编译为 ts3plugin.res（项目路径可能含空格，不能交给 CMake RC 规则）
        if(EXISTS "${CMAKE_BINARY_DIR}/ts3plugin.res")
            target_link_options(TS3ScreenShare_win64 PRIVATE "${CMAKE_BINARY_DIR}/ts3plugin.res")
        endif()
    endif()

    set_target_properties(TS3ScreenShare_win64 PROPERTIES
        PREFIX ""
        OUTPUT_NAME "TS3ScreenShare_win64"
        RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}/bin"
        LIBRARY_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}/bin"
    )
else()
    find_package(Threads REQUIRED)

    add_library(TS3ScreenShare_linux64 SHARED
        src/plugin.c
        src/util.c
        src/pipe_bridge.c
        src/sig_proto.c
    )

    target_include_directories(TS3ScreenShare_linux64 PRIVATE
        "${CMAKE_CURRENT_SOURCE_DIR}/src"
        "${TS3SDK_DIR}/include"
    )

    target_compile_features(TS3ScreenShare_linux64 PRIVATE c_std_11)
    target_compile_definitions(TS3ScreenShare_linux64 PRIVATE TS3SS_VERSION="${PROJECT_VERSION}")
    target_compile_options(TS3ScreenShare_linux64 PRIVATE
        -Wall -Wextra -Wno-unused-parameter -Wno-unused-function -Wformat=2 -Wformat-truncation=2 -O2 -fvisibility=hidden
    )
    target_link_libraries(TS3ScreenShare_linux64 PRIVATE Threads::Threads ${CMAKE_DL_LIBS})

    set_target_properties(TS3ScreenShare_linux64 PROPERTIES
        PREFIX "lib"
        OUTPUT_NAME "TS3ScreenShare_linux64"
        LIBRARY_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}/bin"
    )
endif()

# 输出插件图标（可选）：标题菜单目前不使用自定义图标